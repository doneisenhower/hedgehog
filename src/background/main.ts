/**
 * Background entry point (persistent MV2 page).
 *
 * ORDER MATTERS: blocking network listeners are registered synchronously at the
 * top of this module, before any await, so no request at browser startup can
 * get through before we have made a decision. Until the stored state is
 * loaded, every request waits on `ready`.
 */
import { decide, tabBypassReason } from "../core/routing";
import type { Decision, RequestInfo } from "../core/types";
import { fetchRegions, login, probe, tokenValid } from "../pia/api";
import { measureAll } from "../net/latency";
import { applyPrivacy } from "../privacy/leaks";
import type { Request, Response, StateBroadcast, UiState } from "../shared/messages";
import { validateSettings } from "../storage/schema";
import { load, save } from "../storage/store";
import { Controller } from "./controller";

const HOLD_WHILE_CONNECTING_MS = 15_000;
const READY_TIMEOUT_MS = 10_000;
const EXT_ORIGIN = browser.runtime.getURL("/");

/** Port 9 (discard) on loopback: nothing listens there, so the connection fails at once. */
const BLACKHOLE = { type: "http", host: "127.0.0.1", port: 9, failoverTimeout: 1 } as const;

let ctrl: Controller | null = null;
let resolveReady!: () => void;
const ready = new Promise<void>((r) => (resolveReady = r));

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  return Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);
}

/** Single decision path for both listeners. Never throws, and never defaults to direct. */
async function route(details: RequestInfo): Promise<Decision> {
  if ((await withTimeout(ready, READY_TIMEOUT_MS)) === "timeout" || !ctrl) {
    return { kind: "block", reason: "not-ready" };
  }
  let d = decide(ctrl.snapshot(), details);
  if (d.kind === "block" && ctrl.getStatus() === "connecting") {
    await ctrl.whenSettled(HOLD_WHILE_CONNECTING_MS);
    d = decide(ctrl.snapshot(), details);
  }
  return d;
}

// ---- Leak tripwire bookkeeping: requestIds we sent to the PIA proxy ----
const proxiedRequests = new Map<string, string>(); // requestId -> proxy host
function rememberProxied(id: string, host: string) {
  if (proxiedRequests.size > 10_000) {
    // Drop the oldest half; entries are normally removed on completion.
    let n = 0;
    for (const k of proxiedRequests.keys()) {
      if (n++ > 5_000) break;
      proxiedRequests.delete(k);
    }
  }
  proxiedRequests.set(id, host);
}

// ---------------- Listener 1: proxy.onRequest ----------------
browser.proxy.onRequest.addListener(
  async (details: browser.proxy._OnRequestDetails) => {
    try {
      const d = await route(details as RequestInfo);
      if (d.kind !== "proxy") proxiedRequests.delete(details.requestId); // e.g. redirect to a bypassed host
      switch (d.kind) {
        case "direct":
          return { type: "direct" };
        case "proxy":
          rememberProxied(details.requestId, d.proxy.host);
          return {
            type: "https",
            host: d.proxy.host,
            port: d.proxy.port,
            proxyAuthorizationHeader: d.proxy.authHeader,
            connectionIsolationKey: d.proxy.isolationKey,
            // Firefox otherwise marks a failed proxy as bad for 30 min, which
            // shows up as constant proxy errors long after the proxy is fine.
            failoverTimeout: 1,
          };
        case "block":
          return BLACKHOLE;
      }
    } catch (e) {
      console.error("proxy.onRequest failed; blocking", e);
      return BLACKHOLE;
    }
  },
  { urls: ["<all_urls>"] },
);

browser.proxy.onError.addListener((err) => {
  console.warn("proxy.onError", err);
  ctrl?.onProxyFailure(String((err as { message?: string }).message ?? err));
});

// ---------------- Listener 2: webRequest kill switch ----------------
// A second, independent layer: blocked requests are cancelled before any
// connection is attempted, so a block never depends on the blackhole proxy.
// A blocked top-level navigation goes to a local explanation page instead of
// failing silently.
const BLOCKED_PAGE = browser.runtime.getURL("/ui/blocked/index.html");
browser.webRequest.onBeforeRequest.addListener(
  async (details) => {
    try {
      const d = await route(details as RequestInfo);
      if (d.kind !== "block") return {};
      if (details.type === "main_frame" && /^https?:/.test(details.url)) {
        return { redirectUrl: `${BLOCKED_PAGE}?url=${encodeURIComponent(details.url)}` };
      }
      return { cancel: true };
    } catch {
      return { cancel: true };
    }
  },
  { urls: ["<all_urls>"] },
  ["blocking"],
);

// We authenticate with proxyAuthorizationHeader, so a challenge from our own
// proxy means PIA rejected the token. `cancel` is ignored for Firefox's own
// background requests (it shows a login prompt instead), so we answer with
// renewed credentials. If renewal needs the user, page requests are
// cancelled and background requests wait for a new login. Credentials are
// never given to a proxy that isn't ours, and never more than twice per request.
const authTries = new Map<string, number>();
const LOGIN_WAIT_MS = 5 * 60_000;
browser.webRequest.onAuthRequired.addListener(
  async (details): Promise<browser.webRequest.BlockingResponse> => {
    if (!details.isProxy) return {}; // site auth: let Firefox handle it normally
    const c = ctrl;
    if (!c?.isOurProxy(details.challenger?.host, details.challenger?.port)) return { cancel: true };
    const tries = (authTries.get(details.requestId) ?? 0) + 1;
    authTries.set(details.requestId, tries);
    if (authTries.size > 2_000) authTries.clear();
    if (tries <= 2) {
      const creds = await c.proxyAuthCredentials();
      if (creds) return { authCredentials: creds };
    }
    const fromPage = details.tabId !== -1;
    if (!fromPage && tries <= 3) {
      const creds = await c.waitForLogin(LOGIN_WAIT_MS);
      if (creds) return { authCredentials: creds };
    }
    return { cancel: true };
  },
  { urls: ["<all_urls>"] },
  ["blocking"],
);

// Tripwire: a request we routed to the proxy must not reach the network
// without it (e.g. Firefox failing over to DIRECT). Cache and service-worker
// responses have no proxyInfo and no remote ip, so they are skipped.
browser.webRequest.onResponseStarted.addListener(
  (details) => {
    const host = proxiedRequests.get(details.requestId);
    if (host === undefined) return;
    proxiedRequests.delete(details.requestId);
    const x = details as { proxyInfo?: { host?: string; type?: string } | null; ip?: string; fromCache?: boolean };
    if (x.fromCache || !x.ip) return;
    const pi = x.proxyInfo;
    if (!pi || pi.type === "direct" || pi.host !== host) {
      ctrl?.onLeakDetected(`${new URL(details.url).host} via ${pi ? `${pi.type} ${pi.host}` : "DIRECT"}`);
    }
  },
  { urls: ["<all_urls>"] },
);

browser.webRequest.onErrorOccurred.addListener(
  (details) => {
    const host = proxiedRequests.get(details.requestId);
    proxiedRequests.delete(details.requestId);
    authTries.delete(details.requestId);
    if (host === undefined) return;
    const err = details.error ?? "";
    if (err === "NS_BINDING_ABORTED" || err === "NS_ERROR_ABORT") return; // user navigated away
    if (err.includes("PROXY_AUTHENTICATION")) {
      ctrl?.onAuthRejected();
    } else if (/PROXY|NET_TIMEOUT|NET_RESET|CONNECTION_REFUSED|UNKNOWN_HOST|NET_INTERRUPT/.test(err)) {
      ctrl?.onProxyFailure(`${err} for ${new URL(details.url).host}`);
    }
  },
  { urls: ["<all_urls>"] },
);

browser.webRequest.onBeforeRedirect.addListener(
  (details) => {
    proxiedRequests.delete(details.requestId);
  },
  { urls: ["<all_urls>"] },
);
browser.webRequest.onCompleted.addListener(
  (details) => {
    authTries.delete(details.requestId);
  },
  { urls: ["<all_urls>"] },
);

// ---------------- Messaging (popup / options only) ----------------
/**
 * Only our own extension pages (popup, options) may control the background.
 * Content scripts report the web page's URL as sender.url, so they fail this
 * check. sender.tab can't be used here, because the options page runs in a tab.
 */
function isTrustedSender(sender: browser.runtime.MessageSender): boolean {
  return sender.id === browser.runtime.id && (sender.url ?? "").startsWith(EXT_ORIGIN);
}

browser.runtime.onMessage.addListener((msg: unknown, sender): Promise<Response> | undefined => {
  if (!isTrustedSender(sender)) return undefined;
  return handleMessage(msg as Request);
});

async function handleMessage(req: Request): Promise<Response> {
  await ready;
  const c = ctrl!;
  try {
    switch (req?.type) {
      case "getState":
        await c.refreshIncognito();
        break;
      case "setIntent":
        await c.setIntent(!!req.on, typeof req.region === "string" ? req.region : undefined);
        break;
      case "login":
        if (typeof req.username !== "string" || typeof req.password !== "string" || !req.username || !req.password) {
          return { ok: false, error: "Username and password are required.", state: c.uiState() };
        }
        await c.login(req.username.trim(), req.password, !!req.remember);
        break;
      case "logout":
        await c.logout();
        break;
      case "saveSettings":
        await c.saveSettings(validateSettings(req.settings));
        break;
      case "refreshLatency":
        await c.refreshLatency();
        break;
      case "reconnect":
        void c.manualReconnect();
        break;
      case "getEvents":
        return { ok: true, state: c.uiState(), events: c.getEvents() };
      case "clearEvents":
        await c.clearEvents();
        return { ok: true, state: c.uiState(), events: [] };
      case "tabBypass": {
        const tab = await browser.tabs.get(Number(req.tabId)).catch(() => null);
        return { ok: true, state: c.uiState(), tabBypass: tab ? tabBypassReason(c.snapshot(), tab) : null };
      }
      default:
        return { ok: false, error: "unknown request" };
    }
    return { ok: true, state: c.uiState() };
  } catch (e) {
    const error =
      e && typeof e === "object" && "kind" in e && (e as { kind: string }).kind === "auth"
        ? "Wrong username or password."
        : e && typeof e === "object" && "kind" in e && (e as { kind: string }).kind === "rate-limit"
          ? "Too many attempts; wait a minute and try again."
          : e instanceof Error
            ? e.message
            : String(e);
    return { ok: false, error, state: c.uiState() };
  }
}

// ---------------- Badge ----------------
const BADGE: Record<UiState["status"], { text: string; color: string; title: string }> = {
  off: { text: "", color: "#6b7280", title: "Hedgehog: off (traffic goes direct)" },
  connecting: { text: "…", color: "#6b7280", title: "Hedgehog: connecting (traffic held)" },
  connected: { text: "ON", color: "#2f7d4f", title: "Hedgehog: protected" },
  degraded: { text: "!", color: "#d97706", title: "Hedgehog: checking connection" },
  blocked: { text: "✕", color: "#c53030", title: "Hedgehog: curled up (kill switch engaged)" },
};

const ICONS: Record<UiState["status"], string> = {
  off: "/icons/hedgehog-off.svg",
  connecting: "/icons/hedgehog.svg",
  connected: "/icons/hedgehog.svg",
  degraded: "/icons/hedgehog.svg",
  blocked: "/icons/hedgehog-curled.svg",
};
let lastIcon = "";

function onChange(state: UiState): void {
  const b = BADGE[state.status];
  if (ICONS[state.status] !== lastIcon) {
    lastIcon = ICONS[state.status];
    void browser.browserAction.setIcon({ path: lastIcon });
  }
  const warn = (state.warnings.length > 0 || state.showPrivateWindowWarning) && state.intent.on;
  void browser.browserAction.setBadgeText({ text: warn && state.status === "connected" ? "ON!" : b.text });
  void browser.browserAction.setBadgeBackgroundColor({ color: warn && state.status === "connected" ? "#d97706" : b.color });
  void browser.browserAction.setTitle({
    title: b.title + (state.currentRegion ? ` · ${state.currentRegion.name}` : "") + (warn ? " · see warnings" : ""),
  });
  const msg: StateBroadcast = { type: "state", state };
  browser.runtime.sendMessage(msg).catch(() => undefined); // no popup open
  scheduleTabBadges();
}

// ---------------- Per-tab "bypassed" indicator ----------------
// A tab whose page goes direct while the proxy is on gets its own badge.
// Tab-specific values override the global badge; null resets the tab to it.
async function updateTabBadge(tab: browser.tabs.Tab): Promise<void> {
  if (tab.id === undefined || !ctrl) return;
  const reason = tabBypassReason(ctrl.snapshot(), tab);
  const tabId = tab.id;
  try {
    if (reason) {
      await browser.browserAction.setBadgeText({ tabId, text: "BYP" });
      await browser.browserAction.setBadgeBackgroundColor({ tabId, color: "#2563eb" });
      await browser.browserAction.setTitle({ tabId, title: `Hedgehog: this tab goes DIRECT (${reason}); your real IP is visible to this site` });
    } else {
      await browser.browserAction.setBadgeText({ tabId, text: null });
      await browser.browserAction.setBadgeBackgroundColor({ tabId, color: null });
      await browser.browserAction.setTitle({ tabId, title: null });
    }
  } catch {
    /* tab closed meanwhile */
  }
}

let tabBadgeTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleTabBadges(): void {
  if (tabBadgeTimer) return;
  tabBadgeTimer = setTimeout(async () => {
    tabBadgeTimer = null;
    const tabs = await browser.tabs.query({}).catch(() => []);
    await Promise.all(tabs.map(updateTabBadge));
  }, 100);
}

browser.tabs.onUpdated.addListener((_id, info, tab) => {
  // Re-apply after navigation too, since Firefox may reset tab-specific values on load.
  if (info.url !== undefined || info.status !== undefined) void updateTabBadge(tab);
});

// ---------------- Startup ----------------
async function start(): Promise<void> {
  const persisted = await load();
  ctrl = new Controller(persisted, {
    login,
    tokenValid,
    fetchRegions,
    probe: () => probe(),
    measureAll: (r) => measureAll(r),
    applyPrivacy,
    save,
    notify: (title, message) => {
      void browser.notifications.create({ type: "basic", title, message, iconUrl: browser.runtime.getURL("/icons/hedgehog.svg") });
    },
    isIncognitoAllowed: () => browser.extension.isAllowedIncognitoAccess(),
    onChange,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    clearLoginDraft: () => void browser.storage.session.remove("loginDraft").catch(() => undefined),
    extensionOrigin: EXT_ORIGIN,
  });
  // init() sets status synchronously before its first await, so routing is
  // correct the moment `ready` resolves.
  const initDone = ctrl.init();
  resolveReady();
  await initDone;

  // Periodic health + token renewal. A persistent page keeps timers running;
  // an alarm is a backstop in case timers are throttled.
  setInterval(() => void ctrl?.tick(), 60_000);
  browser.alarms.create("tick", { periodInMinutes: 5 });
  browser.alarms.onAlarm.addListener((a) => {
    if (a.name === "tick") void ctrl?.tick();
  });

  // Wake detection: a timer that fires much later than scheduled means the
  // machine slept. Old proxy connections are likely dead then.
  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    if (now - last > 45_000) ctrl?.onWake();
    last = now;
  }, 15_000);
  self.addEventListener("online", () => ctrl?.onWake());
}

// Keyboard shortcut (default Alt+Shift+H; changeable in about:addons → ⚙ → Manage Extension Shortcuts).
browser.commands.onCommand.addListener((name) => {
  if (name !== "toggle-proxy" || !ctrl) return;
  const on = !ctrl.snapshot().intentOn;
  void ctrl.setIntent(on);
});

start().catch((e) => {
  // Storage is broken: stay fail-closed. Requests time out on `ready` and get blocked.
  console.error("startup failed", e);
});

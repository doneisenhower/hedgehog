/**
 * The routing decision. Pure and synchronous. Security invariant, enforced by
 * test/routing.property.test.ts:
 *
 *   intentOn  =>  decision is PROXY via a PIA host, BLOCK, or DIRECT for one of
 *                 these explicit reasons only: local, bypass rule, container rule,
 *                 not-listed (proxy_only_listed mode), bootstrap, latency-probe.
 *
 * No path may return DIRECT because of missing or broken state.
 */
import { BOOTSTRAP_DIRECT, PROXY_HOST_RE, STATUS_URL } from "../pia/constants";
import { compileRules, hostMatchesAny, isLocalHost, type ParsedRule } from "./hostmatch";
import type { Decision, RequestInfo, RouterSnapshot, Settings } from "./types";

export const DIRECT_REASONS = [
  "intent-off",
  "local",
  "bypass-rule",
  "container-direct",
  "not-listed",
  "bootstrap",
  "latency-probe",
] as const;

const STATUS = new URL(STATUS_URL);

interface Compiled {
  bypass: ParsedRule[];
  only: ParsedRule[];
}
const compileCache = new WeakMap<Settings, Compiled>();
function compiled(s: Settings): Compiled {
  let c = compileCache.get(s);
  if (!c) {
    c = { bypass: compileRules(s.bypassRules), only: compileRules(s.proxyOnlyRules) };
    compileCache.set(s, c);
  }
  return c;
}

function fromExtension(req: RequestInfo, origin: string): boolean {
  if (req.tabId !== -1 || !origin) return false;
  const src = req.originUrl ?? req.documentUrl ?? "";
  return src.startsWith(origin);
}

export function decide(snap: RouterSnapshot, req: RequestInfo): Decision {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return snap.intentOn ? { kind: "block", reason: "unparseable-url" } : { kind: "direct", reason: "intent-off" };
  }

  if (!snap.intentOn) return { kind: "direct", reason: "intent-off" };

  const host = url.hostname;
  const own = fromExtension(req, snap.extensionOrigin);

  if (own) {
    // The health probe has to go through the proxy being validated, so that PIA
    // can confirm the traffic arrived via its network.
    if (url.protocol === "https:" && url.host === STATUS.host && url.pathname === STATUS.pathname) {
      const p = snap.candidate ?? snap.proxy;
      return p ? { kind: "proxy", proxy: p, reason: "health-probe" } : { kind: "block", reason: "probe-no-proxy" };
    }
    if (url.protocol === "https:" && BOOTSTRAP_DIRECT.some((b) => b.host === url.host && b.pathname === url.pathname)) {
      return { kind: "direct", reason: "bootstrap" };
    }
    if (url.protocol === "https:" && PROXY_HOST_RE.test(host)) {
      return { kind: "direct", reason: "latency-probe" };
    }
  }

  const s = snap.settings;
  if (s.bypassLocal && isLocalHost(host)) return { kind: "direct", reason: "local" };

  const containerRule = req.cookieStoreId && Object.hasOwn(s.containerRules, req.cookieStoreId)
    ? s.containerRules[req.cookieStoreId]
    : undefined;
  if (containerRule === "direct") return { kind: "direct", reason: "container-direct" };

  // Container pinned to its own region: that region's proxy or nothing.
  if (containerRule?.startsWith("region:")) {
    const id = containerRule.slice("region:".length);
    const p = Object.hasOwn(snap.regionProxies, id) ? snap.regionProxies[id] : undefined;
    if ((snap.status === "connected" || snap.status === "degraded") && p) {
      return { kind: "proxy", proxy: p, reason: "container-region" };
    }
    return { kind: "block", reason: "container-region-unavailable" };
  }

  const c = compiled(s);
  if (containerRule !== "proxy") {
    if (hostMatchesAny(host, c.bypass)) return { kind: "direct", reason: "bypass-rule" };
    if (s.mode === "proxy_only_listed" && !hostMatchesAny(host, c.only)) {
      return { kind: "direct", reason: "not-listed" };
    }
  }

  if ((snap.status === "connected" || snap.status === "degraded") && snap.proxy) {
    return { kind: "proxy", proxy: snap.proxy, reason: "proxied" };
  }
  return { kind: "block", reason: `status-${snap.status}` };
}

const BYPASS_LABELS: Record<string, string> = {
  local: "local network address",
  "bypass-rule": "on your bypass list",
  "container-direct": "container set to direct",
  "not-listed": "not in your proxy-only list",
};

/**
 * Why a tab's page goes direct even though the proxy is on, or null if it is
 * proxied (or the proxy is off). Uses the same decide() as real traffic, so
 * the indicator can't disagree with actual routing.
 */
export function tabBypassReason(
  snap: RouterSnapshot,
  tab: { url?: string | undefined; id?: number | undefined; cookieStoreId?: string | undefined },
): string | null {
  if (!snap.intentOn || !tab.url || !/^(https?|wss?):/.test(tab.url)) return null;
  const d = decide(snap, { url: tab.url, tabId: tab.id ?? 0, cookieStoreId: tab.cookieStoreId });
  return d.kind === "direct" ? (BYPASS_LABELS[d.reason] ?? null) : null;
}

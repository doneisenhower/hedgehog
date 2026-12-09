/**
 * Owns all runtime state and side effects. Browser APIs come in through
 * `Deps` so the ladder, health and token logic can be unit-tested with fakes.
 */
import { nextStatus, routesTraffic, type StatusEvent } from "../core/state";
import type { ActiveProxy, Intent, LogEvent, Region, RouterSnapshot, Settings, Status } from "../core/types";
import { rankRegions } from "../net/latency";
import { ApiError, proxyAuthHeader, proxyCredentials, type ProbeResult } from "../pia/api";
import { TOKEN_REFRESH_AFTER_MS } from "../pia/constants";
import { MAX_EVENTS, type Persisted } from "../storage/schema";
import type { UiState } from "../shared/messages";

export interface Deps {
  login(username: string, password: string): Promise<string>;
  tokenValid(token: string): Promise<boolean>;
  fetchRegions(): Promise<Region[]>;
  probe(): Promise<ProbeResult>;
  measureAll(regions: Region[]): Promise<Record<string, number | null>>;
  applyPrivacy(intentOn: boolean, s: Settings): Promise<string[]>;
  save(patch: Partial<Persisted>): Promise<void>;
  notify(title: string, message: string): void;
  isIncognitoAllowed(): Promise<boolean>;
  onChange(state: UiState): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Drops the popup's unsent login form draft (kept in session storage). */
  clearLoginDraft?(): void;
  extensionOrigin: string;
}

const REGION_CACHE_MS = 6 * 60 * 60 * 1000;
const LATENCY_STALE_MS = 30 * 60 * 1000;
const MAX_REGIONS_TRIED = 4;
const ATTEMPTS_PER_REGION = 2;
const FAILURES_BEFORE_RECONNECT = 2;

class NeedsLogin extends Error {}

export class Controller {
  private p: Persisted;
  private status: Status = "off";
  private proxy: ActiveProxy | null = null;
  private candidate: ActiveProxy | null = null;
  private region: Region | null = null;
  private exitIp: string | null = null;
  private lastError: string | null = null;
  private privacyWarnings: string[] = [];
  private incognitoAllowed = true;
  private generation = 0;
  private consecutiveFailures = 0;
  private retryDelayMs = 30_000;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private connecting: Promise<void> | null = null;
  /** Incremented to cancel an in-flight connect ladder. */
  private runId = 0;
  private authRejected = false;
  private latencyAt = 0;
  private probing = false;
  private settleWaiters: Array<() => void> = [];
  private reauthing: Promise<string | null> | null = null;
  private lastForcedLoginAt = Number.NEGATIVE_INFINITY;
  private loginWaiters: Array<(token: string | null) => void> = [];
  private eventsSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private snap: RouterSnapshot;

  constructor(
    initial: Persisted,
    private d: Deps,
  ) {
    this.p = initial;
    this.snap = this.buildSnapshot();
  }

  // ---------- read side ----------

  /** Immutable snapshot for the router; rebuilt on every change. */
  snapshot(): RouterSnapshot {
    return this.snap;
  }

  getStatus(): Status {
    return this.status;
  }

  /** Proxy host user traffic should currently use (for the error/leak tripwires). */
  isOurProxy(host: string | undefined, port: number | undefined): boolean {
    const c = [this.proxy, this.candidate, ...Object.values(this.snap.regionProxies)];
    return c.some((p) => p && p.host === host && (port === undefined || p.port === port));
  }

  /** Resolves when status leaves "connecting", or after `ms`. Used to hold requests. */
  whenSettled(ms: number): Promise<void> {
    if (this.status !== "connecting") return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.settleWaiters.push(done);
    });
  }

  uiState(): UiState {
    const warnings = [...this.privacyWarnings];
    return {
      privateWindowsUnprotected: !this.incognitoAllowed,
      showPrivateWindowWarning: !this.incognitoAllowed && !this.p.settings.dismissPrivateWindowWarning,
      status: this.status,
      intent: { ...this.p.intent },
      loggedIn: !!this.p.auth,
      username: this.p.auth?.username ?? null,
      regions: this.p.regionCache?.regions ?? [],
      latency: { ...this.p.latency },
      currentRegion: this.region,
      exitIp: this.exitIp,
      lastError: this.lastError,
      warnings,
      settings: this.p.settings,
      busy: this.connecting !== null,
    };
  }

  // ---------- lifecycle ----------

  /**
   * Re-checks private-window access. Firefox has no event for this setting
   * changing, so the popup asks each time it opens.
   */
  async refreshIncognito(): Promise<void> {
    const allowed = await this.d.isIncognitoAllowed().catch(() => false);
    if (allowed !== this.incognitoAllowed) {
      this.incognitoAllowed = allowed;
      this.log(allowed ? "info" : "warn", allowed ? "Private windows are now protected" : "Private windows are no longer protected");
      this.changed();
    }
  }

  async init(): Promise<void> {
    // Status must be "connecting" synchronously, before the first await, so
    // the caller can release held requests as soon as init() is called.
    if (this.p.intent.on) {
      this.dispatch({ type: "INTENT_ON" });
      void this.connect("startup");
    } else {
      this.changed();
    }
    this.incognitoAllowed = await this.d.isIncognitoAllowed().catch(() => false);
    await this.refreshPrivacy();
  }

  async setIntent(on: boolean, region?: string): Promise<void> {
    const regionChanged = region !== undefined && region !== this.p.intent.region;
    const intent: Intent = { on, region: region ?? this.p.intent.region };
    const wasOn = this.p.intent.on;
    this.p = { ...this.p, intent };
    if (on !== wasOn || regionChanged) this.log("info", on ? `Turned on (region: ${intent.region})` : "Turned off");
    // Routing changes take effect synchronously; persistence follows.
    if (!on) {
      this.runId++;
      this.clearRetry();
      this.proxy = this.candidate = null;
      this.region = null;
      this.exitIp = null;
      this.lastError = null;
      this.releaseLoginWaiters(null);
      this.dispatch({ type: "INTENT_OFF" });
    } else if (this.status === "off" || this.status === "blocked") {
      this.dispatch({ type: "INTENT_ON" });
      void this.connect("user");
    } else if (regionChanged) {
      // Switching region while connected: block until the new region is
      // validated rather than keep using the old one.
      this.proxy = null;
      this.dispatch({ type: "REGION_CHANGE" });
      void this.connect("region-change", true);
    } else {
      this.changed();
    }
    await this.d.save({ intent });
    await this.refreshPrivacy();
  }

  async login(username: string, password: string, remember: boolean): Promise<void> {
    const token = await this.d.login(username, password);
    const settings = { ...this.p.settings, rememberPassword: remember };
    const auth = { username, password: remember ? password : null, token, obtainedAt: this.d.now() };
    this.p = { ...this.p, auth, settings };
    await this.d.save({ auth, settings });
    this.lastError = null;
    this.releaseLoginWaiters(token);
    this.d.clearLoginDraft?.();
    if (this.p.intent.on && this.status === "blocked") {
      this.dispatch({ type: "INTENT_ON" });
      void this.connect("login");
    } else {
      this.changed();
    }
  }

  async logout(): Promise<void> {
    this.p = { ...this.p, auth: null };
    this.releaseLoginWaiters(null);
    await this.d.save({ auth: null });
    if (this.p.intent.on) {
      this.runId++;
      this.proxy = this.candidate = null;
      this.lastError = "Logged out. Traffic is blocked until you log in or turn the proxy off.";
      this.dispatch({ type: "GIVE_UP" });
    } else {
      this.changed();
    }
  }

  async saveSettings(settings: Settings): Promise<void> {
    const rememberTurnedOff = this.p.settings.rememberPassword && !settings.rememberPassword;
    let auth = this.p.auth;
    if (rememberTurnedOff && auth) auth = { ...auth, password: null };
    this.p = { ...this.p, settings, auth };
    await this.d.save({ settings, auth });
    this.changed();
    await this.refreshPrivacy();
  }

  async refreshLatency(): Promise<void> {
    const regions = this.p.regionCache?.regions;
    if (!regions?.length) return;
    const latency = await this.d.measureAll(regions);
    this.latencyAt = this.d.now();
    this.p = { ...this.p, latency };
    await this.d.save({ latency });
    this.changed();
  }

  async manualReconnect(): Promise<void> {
    if (!this.p.intent.on) return;
    if (this.status === "blocked") this.dispatch({ type: "INTENT_ON" });
    await this.connect("manual", true);
  }

  // ---------- events from the network layer ----------

  /** A request we sent to our proxy failed at the proxy level. */
  onProxyFailure(detail: string): void {
    if (!routesTraffic(this.status) || this.probing || this.connecting) return;
    this.log("warn", `Proxy error: ${detail}`);
    void this.healthCheck("proxy-error");
  }

  /**
   * Credentials to answer a 407 from our own proxy. Firefox ignores
   * `cancel` for its privileged background requests and shows a login prompt
   * instead, so answering with renewed credentials is the only way to keep
   * prompts away. A burst of challenges shares one renewal, with at most one
   * forced login per 30s. Returns null if renewal needs the user.
   */
  async proxyAuthCredentials(): Promise<{ username: string; password: string } | null> {
    const token = await this.renewForChallenge();
    return token ? proxyCredentials(token) : null;
  }

  /** Resolves with fresh credentials once the user logs in again; null on timeout, logout or off. */
  waitForLogin(ms: number): Promise<{ username: string; password: string } | null> {
    return new Promise((resolve) => {
      const done = (token: string | null) => {
        clearTimeout(t);
        resolve(token ? proxyCredentials(token) : null);
      };
      const t = setTimeout(() => {
        this.loginWaiters = this.loginWaiters.filter((w) => w !== done);
        resolve(null);
      }, ms);
      this.loginWaiters.push(done);
    });
  }

  private renewForChallenge(): Promise<string | null> {
    if (this.reauthing) return this.reauthing;
    const auth = this.p.auth;
    if (!auth || !this.p.intent.on) return Promise.resolve(null);
    // Renewed moments ago: this request was sent with the old header.
    if (this.d.now() - this.lastForcedLoginAt < 30_000) return Promise.resolve(auth.token);
    this.lastForcedLoginAt = this.d.now();
    const run = (async (): Promise<string | null> => {
      try {
        const token = await this.ensureToken(true);
        if (this.proxy && this.region) {
          this.proxy = this.makeProxy(this.region, token);
          this.rebuild();
        }
        this.authRejected = false;
        return token;
      } catch (e) {
        if (e instanceof NeedsLogin) {
          if (this.p.intent.on) {
            this.runId++;
            this.fail(e.message, false);
          }
        } else {
          this.onAuthRejected(); // network trouble; the recovery ladder takes over
        }
        return null;
      }
    })().finally(() => {
      this.reauthing = null;
    });
    this.reauthing = run;
    return run;
  }

  private releaseLoginWaiters(token: string | null): void {
    const w = this.loginWaiters;
    this.loginWaiters = [];
    w.forEach((f) => f(token));
  }

  /** Our proxy answered 407: the token in the auth header was rejected. */
  onAuthRejected(): void {
    this.authRejected = true;
    if (routesTraffic(this.status) && !this.connecting) void this.healthCheck("auth-rejected");
  }

  /** A proxied request completed without going through the proxy. */
  onLeakDetected(detail: string): void {
    if (this.status === "off") return;
    this.log("error", `LEAK TRIPWIRE: ${detail}. All traffic blocked.`);
    this.runId++;
    this.proxy = this.candidate = null;
    this.lastError = `Leak tripwire: a request bypassed the proxy (${detail}). All traffic blocked.`;
    this.dispatch({ type: "LEAK_DETECTED" });
    this.d.notify("Traffic blocked: possible leak", this.lastError);
    this.scheduleRetry();
  }

  /** The machine resumed from sleep or the network came back: drop stale connections. */
  onWake(): void {
    if (this.status === "off") return;
    this.log("info", "Woke from sleep or network came back; refreshing connections");
    if (this.proxy) {
      this.proxy = { ...this.proxy, isolationKey: this.newIsolationKey() };
      this.rebuild();
    }
    if (this.status === "blocked") {
      this.clearRetry();
      this.dispatch({ type: "RECONNECT" });
      void this.connect("wake");
    } else {
      void this.healthCheck("wake");
    }
  }

  /** Periodic: health probe while routing, token renewal, cache refresh. */
  async tick(): Promise<void> {
    await this.maybeRefreshToken();
    if (routesTraffic(this.status)) await this.healthCheck("periodic");
  }

  // ---------- internals ----------

  private dispatch(ev: StatusEvent): void {
    const before = this.status;
    this.status = nextStatus(this.status, ev);
    if (before === "connecting" && this.status !== "connecting") {
      const w = this.settleWaiters;
      this.settleWaiters = [];
      w.forEach((f) => f());
    }
    this.changed();
  }

  private changed(): void {
    this.rebuild();
    this.d.onChange(this.uiState());
  }

  private rebuild(): void {
    this.snap = this.buildSnapshot();
  }

  private buildSnapshot(): RouterSnapshot {
    return Object.freeze({
      intentOn: this.p.intent.on,
      status: this.status,
      proxy: this.proxy,
      candidate: this.candidate,
      regionProxies: Object.freeze(this.buildRegionProxies()),
      settings: this.p.settings,
      extensionOrigin: this.d.extensionOrigin,
    });
  }

  /**
   * Proxies for containers pinned to a region. They share the main
   * connection's token and isolation generation, so they rotate with it, and
   * they exist only while the main connection is verified.
   */
  private buildRegionProxies(): Record<string, ActiveProxy> {
    const out: Record<string, ActiveProxy> = {};
    const token = this.p.auth?.token;
    if (!this.proxy || !token || !routesTraffic(this.status)) return out;
    const regions = this.p.regionCache?.regions ?? [];
    for (const rule of Object.values(this.p.settings.containerRules)) {
      if (!rule.startsWith("region:")) continue;
      const id = rule.slice(7);
      const r = regions.find((x) => x.id === id);
      if (r && !out[id]) {
        out[id] = { host: r.host, port: r.port, authHeader: this.proxy.authHeader, isolationKey: `${this.proxy.isolationKey}:${id}` };
      }
    }
    return out;
  }

  // ---------- activity log ----------

  log(level: LogEvent["level"], msg: string): void {
    const events = [...this.p.events, { t: this.d.now(), level, msg }].slice(-MAX_EVENTS);
    this.p = { ...this.p, events };
    (level === "info" ? console.info : level === "warn" ? console.warn : console.error)(`[hedgehog] ${msg}`);
    if (!this.eventsSaveTimer) {
      this.eventsSaveTimer = setTimeout(() => {
        this.eventsSaveTimer = null;
        void this.d.save({ events: this.p.events });
      }, 2000);
    }
  }

  getEvents(): LogEvent[] {
    return [...this.p.events];
  }

  async clearEvents(): Promise<void> {
    this.p = { ...this.p, events: [] };
    await this.d.save({ events: [] });
  }

  private async refreshPrivacy(): Promise<void> {
    this.privacyWarnings = await this.d.applyPrivacy(this.p.intent.on, this.p.settings).catch((e) => [String(e)]);
    this.changed();
  }

  private newIsolationKey(): string {
    this.generation++;
    return `pia-${this.generation}-${Math.random().toString(36).slice(2, 10)}`;
  }

  private makeProxy(region: Region, token: string): ActiveProxy {
    return {
      host: region.host,
      port: region.port,
      authHeader: proxyAuthHeader(token),
      isolationKey: this.newIsolationKey(),
    };
  }

  private async healthCheck(why: string): Promise<void> {
    if (this.probing || this.connecting || !routesTraffic(this.status)) return;
    this.probing = true;
    let res: ProbeResult;
    try {
      res = await this.d.probe();
    } finally {
      this.probing = false;
    }
    if (!routesTraffic(this.status) || this.connecting) return; // state moved on meanwhile
    if (res.ok) {
      this.consecutiveFailures = 0;
      this.authRejected = false;
      this.exitIp = res.ip;
      if (this.status !== "connected") {
        this.lastError = null;
        this.dispatch({ type: "PROBE_OK" });
      } else this.changed();
      return;
    }
    if (res.kind === "leak") {
      this.onLeakDetected(`status endpoint saw ${res.ip || "unknown IP"} outside PIA during ${why} check`);
      return;
    }
    this.consecutiveFailures++;
    this.lastError = `Health check failed (${why}): ${res.detail}`;
    this.log("warn", this.lastError);
    this.dispatch({ type: "FAILURE" });
    // A dead token never recovers by waiting, so check for one and reconnect at once.
    if (!this.authRejected && this.p.auth && (await this.tokenRejected(this.p.auth.token))) this.authRejected = true;
    if (this.connecting || !routesTraffic(this.status)) return;
    if (this.consecutiveFailures >= FAILURES_BEFORE_RECONNECT || this.authRejected) {
      void this.connect(`health:${why}`);
    }
  }

  /**
   * Recovery ladder. Single-flight: concurrent callers share one run, and
   * `force` cancels the current run and starts a new one.
   */
  private connect(why: string, force = false): Promise<void> {
    if (this.connecting && !force) return this.connecting;
    const myRun = ++this.runId;
    this.clearRetry();
    this.dispatch({ type: "RECONNECT" });
    const run = this.runLadder(myRun, why)
      .catch((e) => {
        if (myRun !== this.runId) return;
        this.fail(e instanceof NeedsLogin ? e.message : `Connection failed: ${e instanceof Error ? e.message : e}`, !(e instanceof NeedsLogin));
      })
      .finally(() => {
        if (this.connecting === run) this.connecting = null;
        this.changed();
      });
    this.connecting = run;
    this.changed();
    return run;
  }

  private async runLadder(run: number, why: string): Promise<void> {
    const alive = () => run === this.runId && this.p.intent.on;
    this.log("info", `Connecting (${why})`);

    let token = await this.ensureToken(false);
    if (!alive()) return;
    const regions = await this.ensureRegions();
    if (!alive()) return;
    // Latency drives auto-selection and the failover order.
    if (this.d.now() - this.latencyAt > LATENCY_STALE_MS) {
      await this.refreshLatency().catch(() => undefined);
      if (!alive()) return;
    }

    const ranked = rankRegions(regions, this.p.latency);
    const chosen = this.p.intent.region === "auto" ? undefined : regions.find((r) => r.id === this.p.intent.region);
    if (this.p.intent.region !== "auto" && !chosen) {
      throw new Error(`Region "${this.p.intent.region}" is no longer offered by PIA; pick another region.`);
    }
    const order = chosen
      ? [chosen, ...(this.p.settings.allowRegionFailover ? ranked.filter((r) => r !== chosen) : [])]
      : ranked;

    let refreshedToken = false;
    for (const region of order.slice(0, MAX_REGIONS_TRIED)) {
      for (let attempt = 1; attempt <= ATTEMPTS_PER_REGION; attempt++) {
        if (!alive()) return;
        this.authRejected = false;
        this.candidate = this.makeProxy(region, token);
        this.rebuild();
        const res = await this.d.probe();
        if (!alive()) return;
        if (res.ok) {
          this.proxy = this.candidate;
          this.candidate = null;
          this.region = region;
          this.exitIp = res.ip;
          this.lastError = chosen && region !== chosen ? `${chosen.name} unavailable; using ${region.name}` : null;
          this.consecutiveFailures = 0;
          this.retryDelayMs = 30_000;
          this.log("info", `Connected via ${region.name}, exit IP ${res.ip || "?"}${this.lastError ? ` (${this.lastError})` : ""}`);
          this.dispatch({ type: "PROBE_OK" });
          return;
        }
        this.candidate = null;
        this.rebuild();
        if (res.kind !== "leak") this.log("warn", `${region.name}: attempt ${attempt} failed (${res.detail})`);
        if (res.kind === "leak") {
          this.onLeakDetected(`probe through ${region.host} arrived from ${res.ip || "unknown IP"}`);
          return;
        }
        // Is it the token? Ask the API directly, once per ladder.
        if (!refreshedToken && (this.authRejected || (await this.tokenRejected(token)))) {
          refreshedToken = true;
          token = await this.ensureToken(true);
          attempt--; // retry this region with the new token
          continue;
        }
        if (attempt < ATTEMPTS_PER_REGION) await this.d.sleep(1000);
      }
    }
    throw new Error("No PIA proxy region is reachable. Traffic is blocked; retrying automatically.");
  }

  private async tokenRejected(token: string): Promise<boolean> {
    try {
      return !(await this.d.tokenValid(token));
    } catch {
      return false; // network problem, not a token problem
    }
  }

  private async ensureToken(forceRefresh: boolean): Promise<string> {
    const auth = this.p.auth;
    if (!auth) throw new NeedsLogin("Log in to connect. Traffic is blocked until you do or turn the proxy off.");
    const stale = this.d.now() - auth.obtainedAt > TOKEN_REFRESH_AFTER_MS;
    if (!forceRefresh && !stale) return auth.token;
    if (!auth.password) {
      if (forceRefresh) {
        throw new NeedsLogin("Your PIA session expired. Log in again (traffic stays blocked until then).");
      }
      return auth.token; // still usable; a rejection later will force re-login
    }
    try {
      const token = await this.d.login(auth.username, auth.password);
      this.log("info", "PIA session renewed");
      const next = { ...auth, token, obtainedAt: this.d.now() };
      this.p = { ...this.p, auth: next };
      await this.d.save({ auth: next });
      return token;
    } catch (e) {
      if (e instanceof ApiError && e.kind === "auth") {
        throw new NeedsLogin("PIA rejected the saved credentials. Log in again.");
      }
      if (forceRefresh) throw e;
      return auth.token; // couldn't renew early; the current token is still valid for now
    }
  }

  /** Proactive renewal while connected, swapping the proxy credentials in place. */
  private async maybeRefreshToken(): Promise<void> {
    const auth = this.p.auth;
    if (!auth?.password || this.connecting) return;
    if (this.d.now() - auth.obtainedAt <= TOKEN_REFRESH_AFTER_MS) return;
    try {
      const token = await this.ensureToken(true);
      if (this.proxy && this.region) {
        this.proxy = this.makeProxy(this.region, token);
        this.rebuild();
      }
    } catch (e) {
      if (e instanceof NeedsLogin && this.p.intent.on) {
        this.d.notify("PIA session problem", e.message);
        this.lastError = e.message;
        this.changed();
      }
    }
  }

  private async ensureRegions(): Promise<Region[]> {
    const cache = this.p.regionCache;
    if (cache && this.d.now() - cache.fetchedAt < REGION_CACHE_MS) return cache.regions;
    try {
      const regions = await this.d.fetchRegions();
      if (cache) this.reportRegionChanges(cache.regions, regions);
      const regionCache = { fetchedAt: this.d.now(), regions };
      this.p = { ...this.p, regionCache };
      await this.d.save({ regionCache });
      this.latencyAt = 0;
      return regions;
    } catch (e) {
      if (cache?.regions.length) return cache.regions; // stale list beats no list
      throw e;
    }
  }

  private reportRegionChanges(before: Region[], after: Region[]): void {
    const now = new Set(after.map((r) => r.id));
    const was = new Set(before.map((r) => r.id));
    const removed = before.filter((r) => !now.has(r.id));
    const added = after.filter((r) => !was.has(r.id));
    if (!removed.length && !added.length) return;
    const parts = [
      removed.length ? `removed ${removed.map((r) => r.name).join(", ")}` : "",
      added.length ? `added ${added.map((r) => r.name).join(", ")}` : "",
    ].filter(Boolean);
    this.log("info", `PIA region list changed: ${parts.join("; ")}`);
    const yours = new Set([
      this.p.intent.region,
      ...this.p.settings.favoriteRegions,
      ...Object.values(this.p.settings.containerRules).filter((r) => r.startsWith("region:")).map((r) => r.slice(7)),
    ]);
    const lostYours = removed.filter((r) => yours.has(r.id));
    if (lostYours.length) {
      this.d.notify(
        "Hedgehog: a region you use is gone",
        `PIA no longer offers ${lostYours.map((r) => r.name).join(", ")}. Pick another region in the popup or settings.`,
      );
    }
  }

  private fail(message: string, retry: boolean): void {
    this.proxy = this.candidate = null;
    this.region = null;
    this.exitIp = null;
    const firstTime = this.status !== "blocked";
    this.lastError = message;
    this.log("error", `Kill switch engaged: ${message}`);
    this.dispatch({ type: "GIVE_UP" });
    if (firstTime) this.d.notify("PIA proxy: traffic blocked", message);
    if (retry) this.scheduleRetry();
  }

  private scheduleRetry(): void {
    this.clearRetry();
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, 5 * 60_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.p.intent.on && this.status === "blocked") void this.connect("retry");
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
}

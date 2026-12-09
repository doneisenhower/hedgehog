/** A PIA HTTPS proxy region, validated from serverlist.piaservers.net/proxy. */
export interface Region {
  /** Stable id: the region's DNS label, e.g. "au-sydney". */
  id: string;
  name: string;
  iso: string;
  host: string;
  port: number;
}

/**
 * What is actually happening, as opposed to what the user asked for (`Intent`).
 * - off:        user turned the proxy off; traffic goes direct.
 * - connecting: establishing/validating a proxy; traffic is held, then blocked.
 * - connected:  last health probe confirmed traffic exits through PIA.
 * - degraded:   a failure was seen; still routing via proxy while re-probing.
 * - blocked:    kill switch engaged; nothing leaves except explicit bypasses.
 */
export type Status = "off" | "connecting" | "connected" | "degraded" | "blocked";

export interface Intent {
  on: boolean;
  /** Region id, or "auto" for lowest-latency. */
  region: string;
}

export interface ActiveProxy {
  host: string;
  port: number;
  /** Full "Basic ..." value for the Proxy-Authorization header. */
  authHeader: string;
  /** Changes on every reconnect/token refresh so Firefox drops stale connections. */
  isolationKey: string;
}

export type WebRtcMode = "proxy_only" | "disable";
export type ContainerRule = "proxy" | "direct" | `region:${string}`;

export interface LogEvent {
  t: number;
  level: "info" | "warn" | "error";
  msg: string;
}
export type RouteMode = "proxy_all" | "proxy_only_listed";

export interface Settings {
  /** Never proxy localhost, private and link-local addresses, and .local names. */
  bypassLocal: boolean;
  /** Hosts that always go direct (split tunnel). Ignored entries are reported in the UI. */
  bypassRules: string[];
  mode: RouteMode;
  /** In proxy_only_listed mode, only these hosts are proxied. */
  proxyOnlyRules: string[];
  /** cookieStoreId -> route override for that container: proxy, direct, or "region:<id>". */
  containerRules: Record<string, ContainerRule>;
  /** Region ids pinned to the top of the region list. */
  favoriteRegions: string[];
  /** If the chosen region fails, allow automatically moving to the next-best region. */
  allowRegionFailover: boolean;
  /** Store the password so expired tokens can be renewed without user action. */
  rememberPassword: boolean;
  /** User hid the "private windows are not protected" warning in the popup. */
  dismissPrivateWindowWarning: boolean;
  privacy: {
    webrtc: WebRtcMode;
    trackingProtection: boolean;
    blockHyperlinkAuditing: boolean;
    firstPartyIsolate: boolean;
    blockGeolocation: boolean;
  };
}

export type Decision =
  | { kind: "direct"; reason: string }
  | { kind: "proxy"; proxy: ActiveProxy; reason: string }
  | { kind: "block"; reason: string };

/** Minimal request description the router needs (subset of proxy.onRequest details). */
export interface RequestInfo {
  url: string;
  tabId: number;
  originUrl?: string | undefined;
  documentUrl?: string | undefined;
  cookieStoreId?: string | undefined;
}

/** Everything `decide` needs, as an immutable snapshot. */
export interface RouterSnapshot {
  intentOn: boolean;
  status: Status;
  /** Proxy for user traffic (set while connected/degraded). */
  proxy: ActiveProxy | null;
  /** Proxy being validated (connecting); only the extension's health probe may use it. */
  candidate: ActiveProxy | null;
  /** Per-region proxies for containers mapped to a specific region (only while routable). */
  regionProxies: Readonly<Record<string, ActiveProxy>>;
  settings: Settings;
  /** moz-extension://<uuid>/ of this extension. */
  extensionOrigin: string;
}

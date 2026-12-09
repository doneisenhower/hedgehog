/**
 * Versioned persistent state. Every value read from storage goes through
 * these validators: anything invalid is replaced with a safe default, never
 * trusted. Defaults are the safest reasonable choice.
 */
import type { ContainerRule, Intent, LogEvent, Region, Settings } from "../core/types";
import { PROXY_HOST_RE, PROXY_PORTS } from "../pia/constants";

export const SCHEMA_VERSION = 1;

export interface AuthState {
  username: string;
  /** Only present if settings.rememberPassword. */
  password: string | null;
  token: string;
  obtainedAt: number;
}

export interface RegionCache {
  fetchedAt: number;
  regions: Region[];
}

export interface Persisted {
  schemaVersion: number;
  settings: Settings;
  intent: Intent;
  auth: AuthState | null;
  regionCache: RegionCache | null;
  /** region id -> latency ms (null = unreachable) */
  latency: Record<string, number | null>;
  /** Recent activity, newest last (capped). */
  events: LogEvent[];
}

export const MAX_EVENTS = 300;

export function defaultSettings(): Settings {
  return {
    bypassLocal: true,
    bypassRules: [],
    mode: "proxy_all",
    proxyOnlyRules: [],
    containerRules: {},
    favoriteRegions: [],
    allowRegionFailover: true,
    rememberPassword: true,
    dismissPrivateWindowWarning: false,
    privacy: {
      webrtc: "proxy_only",
      trackingProtection: true,
      blockHyperlinkAuditing: true,
      firstPartyIsolate: false,
      blockGeolocation: false,
    },
  };
}

export function defaults(): Persisted {
  return {
    schemaVersion: SCHEMA_VERSION,
    settings: defaultSettings(),
    intent: { on: false, region: "auto" },
    auth: null,
    regionCache: null,
    latency: {},
    events: [],
  };
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
const str = (v: unknown, d: string, max = 512) => (typeof v === "string" && v.length <= max ? v : d);
const strArr = (v: unknown, maxItems = 2000) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length <= 300).slice(0, maxItems) : [];
const oneOf = <T extends string>(v: unknown, opts: readonly T[], d: T): T =>
  typeof v === "string" && (opts as readonly string[]).includes(v) ? (v as T) : d;

export function validateSettings(v: unknown): Settings {
  const d = defaultSettings();
  if (!isObj(v)) return d;
  const p = isObj(v.privacy) ? v.privacy : {};
  const cr: Settings["containerRules"] = {};
  if (isObj(v.containerRules)) {
    for (const [k, val] of Object.entries(v.containerRules)) {
      if (k.length <= 200 && typeof val === "string" && (val === "proxy" || val === "direct" || /^region:[a-z0-9]+(?:-[a-z0-9]+)*$/.test(val))) {
        cr[k] = val as ContainerRule;
      }
    }
  }
  return {
    bypassLocal: bool(v.bypassLocal, d.bypassLocal),
    bypassRules: strArr(v.bypassRules),
    mode: oneOf(v.mode, ["proxy_all", "proxy_only_listed"] as const, d.mode),
    proxyOnlyRules: strArr(v.proxyOnlyRules),
    containerRules: cr,
    favoriteRegions: strArr(v.favoriteRegions, 100).filter((x) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(x)),
    allowRegionFailover: bool(v.allowRegionFailover, d.allowRegionFailover),
    rememberPassword: bool(v.rememberPassword, d.rememberPassword),
    dismissPrivateWindowWarning: bool(v.dismissPrivateWindowWarning, d.dismissPrivateWindowWarning),
    privacy: {
      webrtc: oneOf(p.webrtc, ["proxy_only", "disable"] as const, d.privacy.webrtc),
      trackingProtection: bool(p.trackingProtection, d.privacy.trackingProtection),
      blockHyperlinkAuditing: bool(p.blockHyperlinkAuditing, d.privacy.blockHyperlinkAuditing),
      firstPartyIsolate: bool(p.firstPartyIsolate, d.privacy.firstPartyIsolate),
      blockGeolocation: bool(p.blockGeolocation, d.privacy.blockGeolocation),
    },
  };
}

export function validateRegion(v: unknown): Region | null {
  if (!isObj(v)) return null;
  const host = typeof v.host === "string" ? v.host.toLowerCase() : "";
  const m = PROXY_HOST_RE.exec(host);
  if (!m || typeof v.port !== "number" || !PROXY_PORTS.includes(v.port)) return null;
  const name = str(v.name, "", 80).trim();
  const iso = str(v.iso, "", 2).toUpperCase();
  if (!name || !/^[A-Z]{2}$/.test(iso)) return null;
  return { id: m[1]!, name, iso, host, port: v.port };
}

function validateAuth(v: unknown): AuthState | null {
  if (!isObj(v)) return null;
  const token = str(v.token, "", 4096);
  const username = str(v.username, "", 256);
  if (!token || token.length < 2 || !username) return null;
  const obtainedAt = typeof v.obtainedAt === "number" && Number.isFinite(v.obtainedAt) ? v.obtainedAt : 0;
  const password = typeof v.password === "string" && v.password.length <= 1024 ? v.password : null;
  return { username, password, token, obtainedAt };
}

export function validate(raw: Obj): Persisted {
  const d = defaults();
  // Future migrations: switch on raw.schemaVersion and transform before validating.
  const intentRaw = isObj(raw.intent) ? raw.intent : {};
  const rc = isObj(raw.regionCache) ? raw.regionCache : null;
  const regions = rc && Array.isArray(rc.regions) ? rc.regions.map(validateRegion).filter((r): r is Region => !!r) : [];
  const latency: Record<string, number | null> = {};
  if (isObj(raw.latency)) {
    for (const [k, val] of Object.entries(raw.latency)) {
      if (val === null || (typeof val === "number" && Number.isFinite(val) && val >= 0)) latency[k] = val;
    }
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    settings: validateSettings(raw.settings),
    intent: {
      on: bool(intentRaw.on, d.intent.on),
      region: str(intentRaw.region, "auto", 100),
    },
    auth: validateAuth(raw.auth),
    regionCache:
      rc && regions.length && typeof rc.fetchedAt === "number" ? { fetchedAt: rc.fetchedAt, regions } : null,
    latency,
    events: Array.isArray(raw.events)
      ? raw.events
          .filter(
            (e): e is LogEvent =>
              isObj(e) && typeof e.t === "number" && typeof e.msg === "string" && ["info", "warn", "error"].includes(e.level as string),
          )
          .map((e) => ({ t: e.t, level: e.level, msg: e.msg.slice(0, 500) }))
          .slice(-MAX_EVENTS)
      : [],
  };
}

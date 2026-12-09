/** PIA HTTP API. All calls time out, never follow redirects, and never send cookies. */
import type { Region } from "../core/types";
import { validateRegion } from "../storage/schema";
import { ACCOUNT_URL, SERVERLIST_URL, STATUS_URL, TOKEN_URL } from "./constants";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly kind: "network" | "auth" | "rate-limit" | "server" | "invalid",
    readonly status?: number,
  ) {
    super(message);
  }
}

export async function fetchWithTimeout(url: string, init: RequestInit, ms: number): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, {
      ...init,
      signal: ctl.signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  } catch (e) {
    throw new ApiError(ctl.signal.aborted ? "timeout" : String(e), "network");
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(res: Response, maxBytes: number): Promise<unknown> {
  const text = await res.text();
  if (text.length > maxBytes) throw new ApiError("response too large", "invalid");
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError("malformed JSON", "invalid");
  }
}

function statusError(res: Response): ApiError {
  if (res.status === 401 || res.status === 403) return new ApiError("authentication rejected", "auth", res.status);
  if (res.status === 429) return new ApiError("too many requests", "rate-limit", res.status);
  return new ApiError(`HTTP ${res.status}`, "server", res.status);
}

/** Exchange credentials for an API token (valid about 24h). */
export async function login(username: string, password: string): Promise<string> {
  const res = await fetchWithTimeout(
    TOKEN_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ username, password }),
    },
    15_000,
  );
  if (!res.ok) throw statusError(res);
  const body = await readJson(res, 64 * 1024);
  const token = (body as { token?: unknown } | null)?.token;
  if (typeof token !== "string" || token.length < 16 || token.length > 4096 || !/^[\x21-\x7e]+$/.test(token)) {
    throw new ApiError("no valid token in response", "invalid");
  }
  return token;
}

/** True if PIA still accepts the token, false if it rejects it; throws on network errors. */
export async function tokenValid(token: string): Promise<boolean> {
  const res = await fetchWithTimeout(
    ACCOUNT_URL,
    { method: "GET", headers: { Authorization: `Token ${token}`, Accept: "application/json" } },
    10_000,
  );
  if (res.ok) return true;
  if (res.status === 401 || res.status === 403) return false;
  throw statusError(res);
}

export async function fetchRegions(): Promise<Region[]> {
  const res = await fetchWithTimeout(SERVERLIST_URL, { method: "GET", headers: { Accept: "application/json" } }, 15_000);
  if (!res.ok) throw statusError(res);
  const body = await readJson(res, 1024 * 1024);
  if (!Array.isArray(body)) throw new ApiError("server list is not an array", "invalid");
  const seen = new Set<string>();
  const regions: Region[] = [];
  for (const raw of body) {
    const r = validateRegion(
      raw && typeof raw === "object" ? { ...(raw as object), host: (raw as { dns?: unknown }).dns } : raw,
    );
    if (r && !seen.has(r.id)) {
      seen.add(r.id);
      regions.push(r);
    }
  }
  if (regions.length === 0) throw new ApiError("server list has no valid regions", "invalid");
  return regions;
}

export type ProbeResult =
  | { ok: true; ip: string }
  | { ok: false; kind: "leak"; ip: string }
  | { ok: false; kind: "network" | "invalid"; detail: string };

/**
 * Asks PIA whether this request arrived through its network. The router sends
 * it through the candidate/active proxy and never direct, so `connected:false`
 * means traffic is escaping the proxy.
 */
export async function probe(timeoutMs = 10_000): Promise<ProbeResult> {
  try {
    const res = await fetchWithTimeout(
      `${STATUS_URL}?t=${Date.now()}`,
      { method: "GET", headers: { Accept: "application/json" } },
      timeoutMs,
    );
    if (!res.ok) return { ok: false, kind: "network", detail: `HTTP ${res.status}` };
    const body = (await readJson(res, 16 * 1024)) as { connected?: unknown; ip?: unknown } | null;
    const ip = typeof body?.ip === "string" ? body.ip.slice(0, 64) : "";
    if (body?.connected === true) return { ok: true, ip };
    if (body?.connected === false) return { ok: false, kind: "leak", ip };
    return { ok: false, kind: "invalid", detail: "unexpected status response" };
  } catch (e) {
    return { ok: false, kind: "network", detail: e instanceof Error ? e.message : String(e) };
  }
}

/** Proxy credentials: the token's first half is the username and the second half the password. */
export function proxyCredentials(token: string): { username: string; password: string } {
  const half = Math.floor(token.length / 2);
  return { username: token.slice(0, half), password: token.slice(half) };
}

export function proxyAuthHeader(token: string): string {
  const { username, password } = proxyCredentials(token);
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

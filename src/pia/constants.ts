/** PIA endpoints, confirmed in docs/pia-api.md. */
import { PIA_API, PROXY_HOST_RE, PROXY_PORTS, SERVERLIST_URL } from "./endpoints";

export { PIA_API, PROXY_HOST_RE, PROXY_PORTS, SERVERLIST_URL };
export const TOKEN_URL = `${PIA_API}/client/v2/token`;
export const ACCOUNT_URL = `${PIA_API}/client/v2/account`;
/** Returns {"connected": boolean, "ip": string}; `connected` means the request came via PIA. */
export const STATUS_URL = `${PIA_API}/client/services/https/status`;

/**
 * Requests that bootstrap the connection and must work without a proxy. They go
 * direct, and only when they come from this extension's own background page.
 * The match is on scheme, host, port and path, never the host alone.
 */
export const BOOTSTRAP_DIRECT: readonly URL[] = [TOKEN_URL, ACCOUNT_URL, SERVERLIST_URL].map((u) => new URL(u));

/** Token lifetime is about 24h; renew well before then. */
export const TOKEN_REFRESH_AFTER_MS = 12 * 60 * 60 * 1000;

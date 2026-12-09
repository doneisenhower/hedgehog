/**
 * Production PIA endpoints. The e2e build swaps this module for
 * endpoints.e2e.ts through a Vite alias (`--mode e2e`), so test endpoints
 * never ship in the production bundle.
 */
export const PIA_API = "https://www.privateinternetaccess.com/api";
export const SERVERLIST_URL = "https://serverlist.piaservers.net/proxy";
/** Every legitimate proxy host must match this; anything else in the server list is rejected. */
export const PROXY_HOST_RE = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.http-proxy\.privateinternetbrowsing\.com$/;
export const PROXY_PORTS: readonly number[] = [443];

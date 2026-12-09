/** Local mock endpoints for the e2e suite (see e2e/mock.mjs). Never used in production builds. */
export const PIA_API = "https://pia-api.test:8443/api";
export const SERVERLIST_URL = "https://serverlist.test:8443/proxy";
export const PROXY_HOST_RE = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.proxy\.test$/;
export const PROXY_PORTS: readonly number[] = [9443, 9444, 9445];

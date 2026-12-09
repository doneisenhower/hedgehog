import type { ActiveProxy, RouterSnapshot } from "../src/core/types";
import { defaultSettings } from "../src/storage/schema";

export const ORIGIN = "moz-extension://11111111-2222-3333-4444-555555555555/";
export const PROXY: ActiveProxy = {
  host: "austria.http-proxy.privateinternetbrowsing.com",
  port: 443,
  authHeader: "Basic dTpw",
  isolationKey: "k1",
};
export function snap(over: Partial<RouterSnapshot> = {}): RouterSnapshot {
  return {
    intentOn: true,
    status: "connected",
    proxy: PROXY,
    candidate: null,
    regionProxies: {},
    settings: defaultSettings(),
    extensionOrigin: ORIGIN,
    ...over,
  };
}

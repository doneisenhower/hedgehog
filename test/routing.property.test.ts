import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DIRECT_REASONS, decide } from "../src/core/routing";
import type { RouterSnapshot, Settings, Status } from "../src/core/types";
import { PROXY_HOST_RE } from "../src/pia/constants";
import { validateSettings } from "../src/storage/schema";
import { ORIGIN, PROXY } from "./fixtures";

const status = fc.constantFrom<Status>("off", "connecting", "connected", "degraded", "blocked");
const proxy = fc.option(fc.constant(PROXY), { nil: null });
const ruleish = fc.oneof(fc.domain(), fc.ipV4(), fc.ipV6(), fc.string(), fc.constantFrom("*.example.com", "=a.b", "10.0.0.0/8", "::/0", "0.0.0.0/0"));
const settings: fc.Arbitrary<Settings> = fc
  .record({
    bypassLocal: fc.boolean(),
    bypassRules: fc.array(ruleish, { maxLength: 5 }),
    mode: fc.constantFrom("proxy_all", "proxy_only_listed", "garbage"),
    proxyOnlyRules: fc.array(ruleish, { maxLength: 5 }),
    containerRules: fc.dictionary(fc.oneof(fc.string(), fc.constantFrom("firefox-container-1", "__proto__")), fc.constantFrom("proxy", "direct", "x", "region:beta", "region:gone", "region:")),
  })
  .map((r) => validateSettings(r));
const host = fc.oneof(fc.domain(), fc.ipV4(), fc.ipV6().map((h) => `[${h}]`), fc.constantFrom(
  "localhost", "www.privateinternetaccess.com", "serverlist.piaservers.net", "austria.http-proxy.privateinternetbrowsing.com"));
const url = fc.oneof(
  fc.tuple(fc.constantFrom("http", "https", "ws", "wss", "ftp"), host, fc.webPath()).map(([s, h, p]) => `${s}://${h}${p}`),
  fc.webUrl(),
  fc.string(),
);
const req = fc.record({
  url,
  tabId: fc.integer({ min: -1, max: 50 }),
  originUrl: fc.option(fc.oneof(fc.constant(ORIGIN + "_generated_background_page.html"), fc.webUrl(), fc.constant("moz-extension://evil/")), { nil: undefined }),
  cookieStoreId: fc.option(fc.constantFrom("firefox-default", "firefox-container-1", "__proto__", "constructor"), { nil: undefined }),
});

describe("routing security invariant", () => {
  it("intent on => proxy via PIA, block, or an explicit direct reason; never throws", () => {
    fc.assert(
      fc.property(status, proxy, proxy, settings, req, (st, p, cand, s, r) => {
        const snap: RouterSnapshot = { intentOn: true, status: st, proxy: p, candidate: cand, regionProxies: p ? { beta: { ...p, host: "beta.http-proxy.privateinternetbrowsing.com" } } : {}, settings: s, extensionOrigin: ORIGIN };
        const d = decide(snap, r);
        if (d.kind === "proxy") {
          expect(PROXY_HOST_RE.test(d.proxy.host)).toBe(true);
        } else if (d.kind === "direct") {
          expect(DIRECT_REASONS).toContain(d.reason);
          expect(d.reason).not.toBe("intent-off");
        }
        // User traffic is only proxied in routable states
        if (d.kind === "proxy" && d.reason === "proxied") {
          expect(["connected", "degraded"]).toContain(st);
        }
        if (d.kind === "proxy" && d.reason === "container-region") {
          expect(["connected", "degraded"]).toContain(st);
        }
      }),
      { numRuns: 20000 },
    );
  });

  it("with no bypass configured, a public web request while on is never direct", () => {
    fc.assert(
      fc.property(status, proxy, req, (st, p, r) => {
        const s = { ...validateSettings({}), bypassLocal: false };
        const snap: RouterSnapshot = { intentOn: true, status: st, proxy: p, candidate: null, regionProxies: {}, settings: s, extensionOrigin: ORIGIN };
        const d = decide(snap, { ...r, tabId: Math.max(r.tabId, 0) });
        expect(d.kind).not.toBe("direct");
      }),
      { numRuns: 20000 },
    );
  });
});

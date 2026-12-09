import { describe, expect, it } from "vitest";
import { decide, tabBypassReason } from "../src/core/routing";
import { defaultSettings } from "../src/storage/schema";
import { ORIGIN, PROXY, snap } from "./fixtures";

const page = (url: string, extra = {}) => ({ url, tabId: 5, originUrl: "https://site.example/", ...extra });
const ext = (url: string) => ({ url, tabId: -1, originUrl: ORIGIN + "_generated_background_page.html" });

describe("decide", () => {
  it("direct when intent off", () => {
    expect(decide(snap({ intentOn: false }), page("https://a.com/")).kind).toBe("direct");
  });
  it("proxies when connected or degraded", () => {
    for (const status of ["connected", "degraded"] as const) {
      const d = decide(snap({ status }), page("https://a.com/"));
      expect(d).toEqual({ kind: "proxy", proxy: PROXY, reason: "proxied" });
    }
  });
  it("blocks when connecting, blocked, or proxy missing", () => {
    for (const status of ["connecting", "blocked"] as const) {
      expect(decide(snap({ status }), page("https://a.com/")).kind).toBe("block");
    }
    expect(decide(snap({ proxy: null }), page("https://a.com/")).kind).toBe("block");
    // `off` status with intent on (inconsistent state) must still block
    expect(decide(snap({ status: "off" }), page("https://a.com/")).kind).toBe("block");
  });
  it("blocks unparseable urls when on", () => {
    expect(decide(snap(), page("not a url")).kind).toBe("block");
  });
  it("local bypass", () => {
    expect(decide(snap({ status: "blocked" }), page("http://192.168.1.1/")).reason).toBe("local");
    const s = { ...defaultSettings(), bypassLocal: false };
    expect(decide(snap({ settings: s }), page("http://192.168.1.1/")).kind).toBe("proxy");
  });
  it("bypass rules", () => {
    const s = { ...defaultSettings(), bypassRules: ["bank.example"] };
    expect(decide(snap({ settings: s }), page("https://www.bank.example/")).reason).toBe("bypass-rule");
    expect(decide(snap({ settings: s }), page("https://evilbank.example/")).kind).toBe("proxy");
  });
  it("proxy_only_listed mode", () => {
    const s = { ...defaultSettings(), mode: "proxy_only_listed" as const, proxyOnlyRules: ["stream.example"] };
    expect(decide(snap({ settings: s }), page("https://stream.example/")).kind).toBe("proxy");
    expect(decide(snap({ settings: s }), page("https://other.example/")).reason).toBe("not-listed");
  });
  it("container rules", () => {
    const s = { ...defaultSettings(), bypassRules: ["a.com"], containerRules: { "firefox-container-1": "direct" as const, "firefox-container-2": "proxy" as const } };
    expect(decide(snap({ settings: s }), page("https://b.com/", { cookieStoreId: "firefox-container-1" })).reason).toBe("container-direct");
    // "proxy" container overrides bypass rules
    expect(decide(snap({ settings: s }), page("https://a.com/", { cookieStoreId: "firefox-container-2" })).kind).toBe("proxy");
    // prototype keys are not rules
    expect(decide(snap({ settings: s }), page("https://b.com/", { cookieStoreId: "__proto__" })).kind).toBe("proxy");
  });

  describe("extension-origin exemptions", () => {
    it("bootstrap endpoints go direct only from our own background page", () => {
      const tok = "https://www.privateinternetaccess.com/api/client/v2/token";
      expect(decide(snap({ status: "blocked" }), ext(tok)).reason).toBe("bootstrap");
      expect(decide(snap({ status: "blocked" }), page(tok)).kind).toBe("block");
      expect(decide(snap({ status: "blocked" }), { ...ext(tok), originUrl: "moz-extension://other/x" }).kind).toBe("block");
      expect(decide(snap({ status: "blocked" }), { ...ext(tok), tabId: 3 }).kind).toBe("block");
      // Same host, other path -> not exempt
      expect(decide(snap({ status: "blocked" }), ext("https://www.privateinternetaccess.com/api/other")).kind).toBe("block");
      // http:// is never exempt
      expect(decide(snap({ status: "blocked" }), ext("http://serverlist.piaservers.net/proxy")).kind).toBe("block");
    });
    it("health probe uses the candidate proxy, never direct", () => {
      const st = "https://www.privateinternetaccess.com/api/client/services/https/status?x=1";
      const cand = { ...PROXY, isolationKey: "cand" };
      expect(decide(snap({ status: "connecting", proxy: null, candidate: cand }), ext(st))).toMatchObject({ kind: "proxy", proxy: cand });
      expect(decide(snap({ status: "connecting", proxy: null, candidate: null }), ext(st)).kind).toBe("block");
      // From a web page, the status URL is ordinary traffic
      expect(decide(snap({ status: "connecting", candidate: cand }), page(st)).kind).toBe("block");
    });
    it("latency probe to PIA proxy hosts goes direct", () => {
      expect(decide(snap({ status: "blocked" }), ext("https://austria.http-proxy.privateinternetbrowsing.com/")).reason).toBe("latency-probe");
      expect(decide(snap({ status: "blocked" }), ext("https://x.http-proxy.privateinternetbrowsing.com.evil.com/")).kind).toBe("block");
    });
  });
});

describe("tabBypassReason", () => {
  const s = { ...defaultSettings(), bypassRules: ["bank.example"], containerRules: { c1: "direct" as const } };
  it("labels bypassed pages", () => {
    expect(tabBypassReason(snap({ settings: s }), { url: "https://www.bank.example/x", id: 3 })).toMatch(/bypass list/);
    expect(tabBypassReason(snap({ settings: s }), { url: "http://192.168.1.1/", id: 3 })).toMatch(/local/);
    expect(tabBypassReason(snap({ settings: s }), { url: "https://a.com/", id: 3, cookieStoreId: "c1" })).toMatch(/container/);
  });
  it("null for proxied pages, blocked pages, internal pages, or when off", () => {
    expect(tabBypassReason(snap({ settings: s }), { url: "https://a.com/", id: 3 })).toBeNull();
    expect(tabBypassReason(snap({ settings: s, status: "blocked" }), { url: "https://a.com/", id: 3 })).toBeNull();
    expect(tabBypassReason(snap({ settings: s }), { url: "about:addons", id: 3 })).toBeNull();
    expect(tabBypassReason(snap({ settings: s, intentOn: false }), { url: "https://www.bank.example/", id: 3 })).toBeNull();
  });
});

describe("container pinned to a region", () => {
  const BETA = { ...PROXY, host: "beta.http-proxy.privateinternetbrowsing.com", isolationKey: "k1:beta" };
  const s = { ...defaultSettings(), bypassRules: ["a.com"], containerRules: { c1: "region:beta" as const, c2: "region:gone" as const } };
  it("routes through that region's proxy, ignoring the bypass list", () => {
    const d = decide(snap({ settings: s, regionProxies: { beta: BETA } }), page("https://a.com/", { cookieStoreId: "c1" }));
    expect(d).toMatchObject({ kind: "proxy", reason: "container-region", proxy: BETA });
  });
  it("blocks (never direct, never the main region) if that region is unavailable", () => {
    expect(decide(snap({ settings: s, regionProxies: { beta: BETA } }), page("https://x.com/", { cookieStoreId: "c2" })).kind).toBe("block");
    expect(decide(snap({ settings: s, regionProxies: {} }), page("https://x.com/", { cookieStoreId: "c1" })).kind).toBe("block");
    expect(decide(snap({ settings: s, status: "blocked", regionProxies: { beta: BETA } }), page("https://x.com/", { cookieStoreId: "c1" })).kind).toBe("block");
  });
  it("local addresses still bypass", () => {
    expect(decide(snap({ settings: s }), page("http://192.168.1.1/", { cookieStoreId: "c1" })).reason).toBe("local");
  });
});

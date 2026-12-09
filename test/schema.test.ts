import { describe, expect, it } from "vitest";
import { defaults, validate, validateRegion } from "../src/storage/schema";

describe("schema", () => {
  it("empty / garbage storage yields safe defaults", () => {
    expect(validate({})).toEqual(defaults());
    const g = validate({ settings: "x", intent: 5, auth: [], regionCache: { regions: "no" }, latency: null });
    expect(g).toEqual(defaults());
  });
  it("defaults are the safe choices", () => {
    const d = defaults();
    expect(d.intent.on).toBe(false);
    expect(d.settings.privacy.webrtc).toBe("proxy_only");
    expect(d.settings.mode).toBe("proxy_all");
    expect(d.settings.bypassRules).toEqual([]);
  });
  it("rejects regions not on the PIA proxy domain or port", () => {
    const ok = { name: "Austria", iso: "at", host: "austria.http-proxy.privateinternetbrowsing.com", port: 443 };
    expect(validateRegion(ok)).toEqual({ id: "austria", name: "Austria", iso: "AT", host: ok.host, port: 443 });
    expect(validateRegion({ ...ok, host: "evil.com" })).toBeNull();
    expect(validateRegion({ ...ok, host: "x.http-proxy.privateinternetbrowsing.com.evil.com" })).toBeNull();
    expect(validateRegion({ ...ok, host: "blade1.frankfurt-rack412.nodes.gen4.ninja" })).toBeNull();
    expect(validateRegion({ ...ok, port: 80 })).toBeNull();
    expect(validateRegion({ ...ok, iso: "XYZ" })).toBeNull();
  });
  it("keeps valid partial settings, fixes invalid fields", () => {
    const v = validate({ settings: { bypassRules: ["a.com", 5], mode: "nope", privacy: { webrtc: "disable" }, containerRules: { c1: "direct", c2: "maybe" } } });
    expect(v.settings.bypassRules).toEqual(["a.com"]);
    expect(v.settings.mode).toBe("proxy_all");
    expect(v.settings.privacy.webrtc).toBe("disable");
    expect(v.settings.privacy.trackingProtection).toBe(true);
    expect(v.settings.containerRules).toEqual({ c1: "direct" });
  });
  it("auth requires token and username", () => {
    expect(validate({ auth: { token: "abcd", username: "" } }).auth).toBeNull();
    expect(validate({ auth: { token: "abcd", username: "p123", obtainedAt: 5 } }).auth).toEqual({ username: "p123", password: null, token: "abcd", obtainedAt: 5 });
  });
});

describe("schema: new fields", () => {
  it("container region rules and favourites are validated", () => {
    const v = validate({ settings: { containerRules: { a: "region:us-east", b: "region:", c: "region:Evil!", d: "direct" }, favoriteRegions: ["austria", "BAD ID", 3] } });
    expect(v.settings.containerRules).toEqual({ a: "region:us-east", d: "direct" });
    expect(v.settings.favoriteRegions).toEqual(["austria"]);
  });
  it("events are validated and capped", () => {
    const events = Array.from({ length: 400 }, (_, i) => ({ t: i, level: "info", msg: `m${i}` }));
    const v = validate({ events: [...events, { t: 1, level: "bogus", msg: "x" }, "junk"] });
    expect(v.events).toHaveLength(300);
    expect(v.events.at(-1)?.msg).toBe("m399");
  });
});

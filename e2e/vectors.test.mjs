/**
 * Leak-vector suite: every way a page can make the browser touch the network,
 * checked at three levels, each detector proven by a proxy-OFF sanity run:
 *
 *   TCP   raw connections to the sentinel servers (catches preconnect etc.)
 *   DNS   Firefox is forced into DoH-only mode (TRR mode 3) against a logging
 *         mock, so every name it resolves itself is recorded
 *   UDP   a STUN server counts WebRTC packets sent outside the proxy
 *
 * Plus: attempts by a web page to abuse the extension's "bootstrap direct"
 * exemption for PIA's login/server-list endpoints.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { EXT, launch } from "./firefox.mjs";
import { PASS, USER, startMocks } from "./mock.mjs";

const SITE = "http://site.test:8080";
const SITE_TLS = "https://site.test:8444";
const BYPASS = "http://bypass.test:8081";
const KINDS = ["css", "prefetch", "font", "bg", "script", "img", "iframe", "fetch", "xhr", "beacon", "sse", "worker", "ws", "dnsname", "sw-fetch"];
const SETTLE_MS = 5000;

let m;
let s;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Loads the kitchen-sink page and waits for its requests to land. */
async function runMatrix(id, pageOrigin, target) {
  await s.driver.get(`${pageOrigin}/matrix?id=${id}&target=${encodeURIComponent(target)}`).catch(() => undefined);
  await sleep(SETTLE_MS);
}
const hitsFor = (id) => m.state.hits.filter((h) => h.path.startsWith(`/r/${id}/`));
const kindsOf = (hits) => new Set(hits.map((h) => h.path.split("/")[3]));
const report = (label, set) => console.log(`  ${label}: ${KINDS.filter((k) => set.has(k)).join(", ") || "(none)"}`);

describe("leak vectors", { timeout: 600_000 }, () => {
  let offKinds;
  before(async () => {
    m = await startMocks();
    s = await launch({
      prefs: {
        // DoH-only DNS through the logging mock: every self-resolved name is recorded.
        "network.trr.mode": 3,
        "network.trr.uri": "https://127.0.0.1:8443/dns-query",
        "network.trr.confirmationNS": "skip",
        "network.trr.allow-rfc1918": true,
        "network.trr.builtin-excluded-domains": "",
        // Let WebRTC use loopback so the STUN detector can see packets when unprotected.
        "media.peerconnection.ice.loopback": true,
        "media.peerconnection.ice.obfuscate_host_addresses": false,
      },
    });
  });
  after(async () => {
    await s?.quit();
    await m?.close();
  });

  it("SANITY (proxy off): every detector sees traffic", async () => {
    const t = Date.now();
    const stun0 = m.state.stunPackets;
    await runMatrix("off", SITE, SITE);
    await runMatrix("offs", SITE_TLS, SITE_TLS);
    offKinds = kindsOf([...hitsFor("off"), ...hitsFor("offs")]);
    report("request kinds seen with proxy OFF", offKinds);
    assert.ok(m.directConns(t).length > 0, "TCP detector saw nothing");
    assert.ok(m.dnsLeaks(t, "dnsleak-off").length > 0, `DNS detector saw nothing: ${JSON.stringify(m.state.dnsQueries.slice(-5))}`);
    assert.ok(m.state.stunPackets > stun0, "STUN detector saw nothing");
    assert.ok(m.state.apiDirect.some((r) => r.path.includes("abuse=off")), "API detector saw nothing");
    assert.ok(offKinds.size >= 10, "matrix page fired too few request kinds to be meaningful");
    console.log(`  DNS names resolved locally: ${[...new Set(m.dnsLeaks(t, "-off").map((q) => q.name))].join(", ")}`);
    console.log(`  STUN packets: ${m.state.stunPackets - stun0}`);
  });

  it("connected: every request kind goes through the proxy; no direct TCP, DNS, UDP or API access", async () => {
    await s.send({ type: "setIntent", on: true });
    const r = await s.send({ type: "login", username: USER, password: PASS, remember: true });
    assert.ok(r.ok, r.error);
    await s.waitFor((x) => x.status === "connected", "connected");
    const t = Date.now();
    const stun0 = m.state.stunPackets;
    await runMatrix("on", SITE, SITE);
    await runMatrix("ons", SITE_TLS, SITE_TLS);
    const hits = [...hitsFor("on"), ...hitsFor("ons")];
    const kinds = kindsOf(hits);
    report("request kinds seen via proxy", kinds);
    assert.deepEqual(hits.filter((h) => !h.viaProxy), [], "some requests arrived DIRECT");
    assert.deepEqual(m.directConns(t), [], "direct TCP connections to the sentinel");
    const dns = m.dnsLeaks(t, "-on");
    assert.deepEqual(dns, [], `Firefox resolved proxied names itself (DNS leak): ${dns.map((q) => q.name)}`);
    assert.equal(m.state.stunPackets - stun0, 0, "WebRTC sent UDP outside the proxy");
    assert.deepEqual(m.state.apiDirect.filter((x) => /abuse=ons?\b/.test(x.path)), [], "a web page used the bootstrap-direct exemption");
    const missing = [...offKinds].filter((k) => !kinds.has(k));
    console.log(`  kinds that fired when off but not via proxy: ${missing.join(", ") || "(none)"}`);
    // Every kind that worked unprotected must also work through the proxy, except
    // link prefetch, which Hedgehog deliberately disables while on.
    assert.deepEqual(missing.filter((k) => k !== "prefetch"), [], "some request kinds no longer work through the proxy");
  });

  it("connected: a bypassed page's own requests go direct, its third-party requests stay proxied", async () => {
    const st = await s.state();
    await s.send({ type: "saveSettings", settings: { ...st.settings, bypassRules: ["bypass.test"] } });
    const t = Date.now();
    const stun0 = m.state.stunPackets;
    await runMatrix("byp", BYPASS, SITE);
    console.log(`  STUN packets from the bypassed page: ${m.state.stunPackets - stun0}`);
    const hits = hitsFor("byp").filter((h) => h.host === "site.test");
    assert.ok(hits.length > 0, "bypassed page's third-party requests didn't arrive at all");
    assert.deepEqual(hits.filter((h) => !h.viaProxy), [], "third-party requests from a bypassed page went DIRECT");
    assert.deepEqual(m.directConns(t), [], "direct TCP to the (non-bypassed) sentinel");
    assert.deepEqual(m.dnsLeaks(t, "-byp"), [], "DNS leak from a bypassed page");
    assert.ok(m.directConns(t, ["bypass"]).length > 0, "the bypassed page itself should load direct");
  });

  it("kill switch engaged: nothing at all reaches the network except the bypassed page", async () => {
    await s.send({ type: "logout" });
    await s.waitFor((x) => x.status === "blocked", "blocked");
    const t = Date.now();
    const stun0 = m.state.stunPackets;
    await s.driver.get(`${SITE}/matrix?id=blk2&target=${encodeURIComponent(SITE)}`).catch(() => undefined);
    await sleep(3000);
    assert.equal(m.state.stunPackets - stun0, 0, "WebRTC UDP from a protected page while blocked");
    const stun1 = m.state.stunPackets;
    await runMatrix("blk", BYPASS, SITE);
    console.log(`  STUN packets from the bypassed page while blocked: ${m.state.stunPackets - stun1}`);
    assert.equal(hitsFor("blk").filter((h) => h.host === "site.test").length, 0, "requests reached the sentinel while blocked");
    assert.equal(hitsFor("blk2").length, 0);
    assert.deepEqual(m.directConns(t), [], "direct TCP while blocked");
    const dns = [...m.dnsLeaks(t, "-blk")];
    assert.deepEqual(dns, [], `DNS lookups while blocked: ${dns.map((q) => q.name)}`);
    assert.deepEqual(m.state.apiDirect.filter((x) => x.path.includes("abuse=blk")), [], "page reached the PIA API directly while blocked");
    // Log back in for the next test
    const r = await s.send({ type: "login", username: USER, password: PASS, remember: true });
    assert.ok(r.ok, r.error);
    await s.waitFor((x) => x.status === "connected", "connected again");
  });

  it("private windows: proxied once the extension is allowed in them", async (t) => {
    const { ADDON_ID } = await import("./firefox.mjs");
    await s.driver.get("about:blank");
    await s.driver.setContext("chrome");
    let granted;
    try {
      // Grant private-browsing access the way about:addons does, then reload the extension.
      granted = await s.driver.executeAsyncScript(`
        const [id, done] = arguments;
        (async () => {
          const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
          const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
          await ExtensionPermissions.add(id, { permissions: ["internal:privateBrowsingAllowed"], origins: [] });
          const addon = await AddonManager.getAddonByID(id);
          setTimeout(() => addon.reload(), 0);
          return true;
        })().then(done, (e) => done("ERR " + e));
      `, ADDON_ID);
    } finally {
      await s.driver.setContext("content");
    }
    if (granted !== true) return t.skip(`could not grant private access: ${granted}`);
    await sleep(3000);
    await s.waitFor((x) => x.status === "connected", "connected after reload", 60_000);
    assert.equal((await s.state()).privateWindowsUnprotected, false, "extension still thinks private windows are unprotected");
    const before = new Set(await s.driver.getAllWindowHandles());
    await s.driver.setContext("chrome");
    await s.driver.executeScript("OpenBrowserWindow({ private: true });");
    await s.driver.setContext("content");
    let handle;
    for (let i = 0; i < 50 && !handle; i++) {
      handle = (await s.driver.getAllWindowHandles()).find((h) => !before.has(h));
      if (!handle) await sleep(100);
    }
    assert.ok(handle, "no private window opened");
    await s.driver.switchTo().window(handle);
    await s.driver.setContext("chrome");
    const isPrivate = await s.driver.executeScript("return PrivateBrowsingUtils.isWindowPrivate(window)");
    await s.driver.setContext("content");
    assert.equal(isPrivate, true, "window is not private");
    const start = Date.now();
    const stun0 = m.state.stunPackets;
    await runMatrix("prv", SITE, SITE);
    const hits = hitsFor("prv");
    report("private window kinds via proxy", kindsOf(hits));
    assert.ok(hits.length >= 10, "private window loaded too little to be meaningful");
    assert.deepEqual(hits.filter((h) => !h.viaProxy), [], "private window requests went DIRECT");
    assert.deepEqual(m.directConns(start), []);
    assert.deepEqual(m.dnsLeaks(start, "-prv"), []);
    assert.equal(m.state.stunPackets - stun0, 0, "WebRTC UDP from a private window");
  });
});

/**
 * End-to-end leak suite: a real Firefox, the e2e build of the extension, and
 * local mock PIA servers. The central assertion everywhere: while the proxy is
 * on, the sentinel server must never see a direct (non-proxied) request
 * except for hosts the user explicitly bypassed.
 *
 * Run: npm run e2e        (HEADFUL=1 to watch)
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { EXT, launch } from "./firefox.mjs";
import { PASS, USER, startMocks } from "./mock.mjs";

let m;
let s;
let n = 0;
const uniq = (p) => `${p}-${++n}-${Date.now()}`;
const SITE = "http://site.test:8080";

function assertNoLeaks(context) {
  const leaks = m.directHits("site.test");
  assert.deepEqual(leaks, [], `${context}: sentinel saw DIRECT requests: ${JSON.stringify(leaks)}`);
}

async function assertNoPrompts(context) {
  const p = await s.takePrompt();
  if (p) s.prompts.push(p);
  assert.deepEqual(s.prompts, [], `${context}: Firefox showed a login prompt`);
}

describe("PIA proxy e2e", { timeout: 600_000 }, () => {
  before(async () => {
    m = await startMocks();
    s = await launch();
  });
  after(async () => {
    await s?.quit();
    await m?.close();
  });

  it("Firefox fails over to DIRECT by default (the risk this suite guards against)", async () => {
    const v = await s.pref("network.proxy.failover_direct");
    console.log(`  network.proxy.failover_direct = ${v}`);
  });

  it("off by default: traffic goes direct, no proxy", async () => {
    const st = await s.state();
    assert.equal(st.status, "off");
    const r = await s.visit(`${SITE}/${uniq("off")}`);
    assert.ok(r.ok);
    assert.equal(m.directHits("site.test").length > 0, true);
    // Let late subresources of this "off" page (e.g. the favicon) arrive
    // before clearing, so they can't be mistaken for leaks later.
    await new Promise((r) => setTimeout(r, 1500));
    m.state.hits.length = 0;
  });

  it("on but not logged in: fail closed, nothing leaves", async () => {
    const r1 = await s.send({ type: "setIntent", on: true });
    assert.equal(r1.state.status, "blocked");
    const r = await s.visit(`${SITE}/${uniq("prelogin")}`);
    assert.equal(r.ok, false);
    assert.ok(r.url.startsWith(`${EXT}/ui/blocked/`), `expected the blocked page, got ${r.url}`);
    assertNoLeaks("pre-login");
  });

  it("login form keeps a draft across popup close/reopen", async () => {
    const { By, until } = await import("selenium-webdriver");
    await s.openPopup();
    await s.driver.wait(until.elementLocated(By.css("input[type=text]")), 5000);
    await s.driver.findElement(By.css("input[type=text]")).sendKeys("p7777777");
    await s.driver.findElement(By.css("input[type=password]")).sendKeys("draft-pw");
    await new Promise((r) => setTimeout(r, 300));
    await s.openPopup(); // reload = popup closed and reopened
    await s.driver.wait(until.elementLocated(By.css("input[type=text]")), 5000);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await s.driver.findElement(By.css("input[type=text]")).getAttribute("value"), "p7777777");
    assert.equal(await s.driver.findElement(By.css("input[type=password]")).getAttribute("value"), "draft-pw");
    // Kept in memory-only session storage, never in storage.local
    const where = await s.driver.executeAsyncScript(`
      const done = arguments[arguments.length - 1];
      Promise.all([browser.storage.session.get("loginDraft"), browser.storage.local.get(null)])
        .then(([sess, local]) => done({ inSession: !!sess.loginDraft, inLocal: JSON.stringify(local).includes("draft-pw") }));
    `);
    assert.deepEqual(where, { inSession: true, inLocal: false });
  });

  it("wrong password is rejected and stays blocked", async () => {
    const r = await s.send({ type: "login", username: USER, password: "nope", remember: true });
    assert.equal(r.ok, false);
    assert.match(r.error, /Wrong username or password/);
    assert.equal(r.state.status, "blocked");
  });

  it("login connects; traffic goes through the proxy; evil server-list entry is rejected", async () => {
    const r = await s.send({ type: "login", username: USER, password: PASS, remember: true });
    assert.ok(r.ok, r.error);
    const draft = await s.driver.executeAsyncScript(
      "const done = arguments[arguments.length - 1]; browser.storage.session.get('loginDraft').then((x) => done(x.loginDraft ?? null));",
    );
    assert.equal(draft, null, "login draft should be wiped after a successful login");
    const st = await s.waitFor((x) => x.status === "connected", "connected");
    assert.equal(st.exitIp, "203.0.113.7");
    assert.deepEqual(st.regions.map((x) => x.id).sort(), ["alpha", "beta", "gamma"]);
    const path = uniq("connected");
    const v = await s.visit(`${SITE}/${path}`);
    assert.ok(v.ok, v.text);
    assert.equal(m.proxiedHits("site.test").filter((h) => h.path === `/${path}`).length, 1);
    assertNoLeaks("connected");
  });

  it("pin region alpha", async () => {
    await s.send({ type: "setIntent", on: true, region: "alpha" });
    const st = await s.waitFor((x) => x.status === "connected" && x.currentRegion?.id === "alpha", "alpha");
    assert.equal(st.intent.region, "alpha");
    const v = await s.visit(`${SITE}/${uniq("alpha")}`);
    assert.ok(v.ok);
    assertNoLeaks("alpha");
  });

  it("CRITICAL: proxy dies mid-session -> no direct requests, then failover to beta", async () => {
    const before = m.state.proxyConnects.beta;
    await m.killProxy("alpha");
    // Hammer navigations while the proxy is dead and the extension is detecting it.
    for (let i = 0; i < 6; i++) {
      await s.visit(`${SITE}/${uniq("dead")}`);
      assertNoLeaks(`dead proxy, navigation ${i}`);
    }
    const st = await s.waitFor((x) => x.status === "connected" && x.currentRegion?.id === "beta", "failover to beta", 60_000);
    assert.match(st.lastError ?? "", /Alpha unavailable; using Beta/);
    assert.ok(m.state.proxyConnects.beta > before);
    const v = await s.visit(`${SITE}/${uniq("after-failover")}`);
    assert.ok(v.ok, v.text);
    assertNoLeaks("after failover");
    await m.reviveProxy("alpha");
  });

  it("proxy resets connections (not refused) -> still no direct requests", async () => {
    await s.send({ type: "setIntent", on: true, region: "beta" });
    await s.waitFor((x) => x.status === "connected" && x.currentRegion?.id === "beta", "beta");
    m.state.proxyModes.beta = "reset";
    for (let i = 0; i < 4; i++) {
      await s.visit(`${SITE}/${uniq("reset")}`);
      assertNoLeaks(`reset proxy, navigation ${i}`);
    }
    m.state.proxyModes.beta = "ok";
    await s.waitFor((x) => x.status === "connected", "recovered", 60_000);
  });

  it("all proxies down -> kill switch blocks everything, then recovers on its own", async () => {
    await s.send({ type: "setIntent", on: true, region: "alpha" });
    await s.waitFor((x) => x.status === "connected" && x.currentRegion?.id === "alpha", "alpha");
    await m.killProxy("alpha");
    await m.killProxy("beta");
    for (let i = 0; i < 4; i++) {
      await s.visit(`${SITE}/${uniq("all-down")}`);
      assertNoLeaks(`all down, navigation ${i}`);
    }
    await s.waitFor((x) => x.status === "blocked", "blocked", 90_000);
    const blockedPath = uniq("blocked");
    const r = await s.visit(`${SITE}/${blockedPath}`);
    assert.equal(r.ok, false);
    assert.ok(r.url.startsWith(`${EXT}/ui/blocked/`), `expected the blocked page, got ${r.url}`);
    assertNoLeaks("blocked");
    await m.reviveProxy("alpha");
    await m.reviveProxy("beta");
    await s.send({ type: "reconnect" }); // runs from the blocked page itself
    await s.waitFor((x) => x.status === "connected", "recovered", 60_000);
    // The blocked page reloads the original URL by itself, through the proxy.
    const end = Date.now() + 10_000;
    while (Date.now() < end && !m.proxiedHits("site.test").some((h) => h.path === `/${blockedPath}`)) {
      await new Promise((res) => setTimeout(res, 200));
    }
    assert.ok(m.proxiedHits("site.test").some((h) => h.path === `/${blockedPath}`), "blocked page did not resume navigation");
    assertNoLeaks("recovered");
  });

  it("token revoked server-side -> silent re-login with the saved password, no prompt, no leak", async () => {
    const loginsBefore = m.state.logins;
    m.state.tokens.clear();
    for (let i = 0; i < 4; i++) {
      await s.visit(`${SITE}/${uniq("revoked")}`);
      assertNoLeaks(`revoked token, navigation ${i}`);
    }
    await s.waitFor((x) => x.status === "connected", "re-auth", 60_000);
    assert.ok(m.state.logins > loginsBefore, "expected an automatic re-login");
    const v = await s.visit(`${SITE}/${uniq("reauthed")}`);
    assert.ok(v.ok, v.text);
    assertNoLeaks("after re-auth");
    await assertNoPrompts("token revoked");
  });

  it("password changed + token revoked -> blocked, no prompt; logging in again recovers", async () => {
    const realPass = m.state.password;
    m.setPassword("changed!");
    m.state.tokens.clear();
    for (let i = 0; i < 3; i++) {
      await s.visit(`${SITE}/${uniq("pw-changed")}`);
      assertNoLeaks(`password changed, navigation ${i}`);
    }
    const st = await s.waitFor((x) => x.status === "blocked", "blocked after failed re-login", 60_000);
    assert.match(st.lastError ?? "", /Log in again/);
    await assertNoPrompts("password changed");
    m.setPassword(realPass);
    const r = await s.send({ type: "login", username: USER, password: PASS, remember: true });
    assert.ok(r.ok, r.error);
    await s.waitFor((x) => x.status === "connected", "connected after re-login", 60_000);
    assert.ok((await s.visit(`${SITE}/${uniq("relogged")}`)).ok);
    assertNoLeaks("after re-login");
    await assertNoPrompts("after re-login");
  });

  it("bypass rule: only the bypassed host goes direct", async () => {
    const st = await s.state();
    await s.send({ type: "saveSettings", settings: { ...st.settings, bypassRules: ["bypass.test"] } });
    const p1 = uniq("bypassed");
    const p2 = uniq("not-bypassed");
    assert.ok((await s.visit(`http://bypass.test:8081/${p1}`)).ok);
    assert.ok((await s.visit(`${SITE}/${p2}`)).ok);
    assert.equal(m.directHits("bypass.test").filter((h) => h.path === `/${p1}`).length, 1);
    assertNoLeaks("bypass");
    // Per-tab indicator: the bypassed tab shows BYP, a proxied tab doesn't.
    await s.visit(`http://bypass.test:8081/${uniq("badge")}`);
    const main = await s.driver.getWindowHandle();
    await s.driver.switchTo().newWindow("tab");
    await s.openPopup();
    const badges = await s.driver.executeAsyncScript(`
      const done = arguments[arguments.length - 1];
      (async () => {
        await new Promise((r) => setTimeout(r, 500));
        const [byp] = await browser.tabs.query({ url: "*://bypass.test/*" });
        const [self] = await browser.tabs.query({ active: true, currentWindow: true });
        return [await browser.browserAction.getBadgeText({ tabId: byp.id }), await browser.browserAction.getBadgeText({ tabId: self.id })];
      })().then(done, (e) => done(["ERR " + e]));
    `);
    assert.deepEqual(badges, ["BYP", "ON!"]); // ON! = connected with a warning (private windows not allowed in tests)
    await s.driver.close();
    await s.driver.switchTo().window(main);
  });

  it("private-window warning can be dismissed; badge drops the warning", async () => {
    let st = await s.state();
    assert.equal(st.showPrivateWindowWarning, true);
    await s.send({ type: "saveSettings", settings: { ...st.settings, dismissPrivateWindowWarning: true } });
    st = await s.state();
    assert.equal(st.showPrivateWindowWarning, false);
    assert.equal(st.privateWindowsUnprotected, true); // still reported, just not nagging
    const badge = await s.driver.executeAsyncScript(
      "const done = arguments[arguments.length - 1]; browser.browserAction.getBadgeText({}).then(done);",
    );
    assert.equal(badge, "ON");
  });

  it("WebRTC exposes no host/srflx candidates while on", async () => {
    await s.visit(`${SITE}/${uniq("webrtc")}`);
    const cands = await s.driver.executeAsyncScript(`
      const done = arguments[arguments.length - 1];
      const out = [];
      try {
        const pc = new RTCPeerConnection({ iceServers: [] });
        pc.createDataChannel("x");
        pc.onicecandidate = (e) => { if (e.candidate) out.push(e.candidate.candidate); else done(out); };
        pc.createOffer().then((o) => pc.setLocalDescription(o));
        setTimeout(() => done(out), 4000);
      } catch (e) { done(["ERR " + e]); }
    `);
    const leaky = cands.filter((c) => / typ (host|srflx) /.test(c) && !/\.local /.test(c));
    assert.deepEqual(leaky, [], `WebRTC candidates exposing addresses: ${JSON.stringify(cands)}`);
  });

  it("privacy settings were applied", async () => {
    assert.equal(await s.pref("media.peerconnection.ice.proxy_only_if_behind_proxy"), true);
    assert.equal(await s.pref("network.dns.disablePrefetch"), true);
  });

  it("no login prompt appeared at any point", async () => {
    await assertNoPrompts("whole run");
  });

  it("turning off goes direct again and restores Firefox defaults", async () => {
    await s.send({ type: "setIntent", on: false });
    await s.waitFor((x) => x.status === "off", "off");
    const p = uniq("off-again");
    assert.ok((await s.visit(`${SITE}/${p}`)).ok);
    assert.equal(m.directHits("site.test").filter((h) => h.path === `/${p}`).length, 1);
    assert.equal(await s.pref("network.dns.disablePrefetch"), false);
  });
});

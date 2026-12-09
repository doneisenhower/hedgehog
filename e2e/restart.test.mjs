/**
 * Startup leak test across a REAL browser restart. A temporarily loaded add-on
 * doesn't survive a restart, so this needs the AMO-signed production build:
 *
 *   SIGNED_XPI=artifacts/<file>.xpi npm run e2e:restart
 *
 * Scenario: open several tabs to the sentinel site while the proxy is off,
 * turn it ON (not logged in, so the kill switch engages), quit, and start
 * Firefox again with session restore. The restored tabs load while the
 * extension starts up, which is the classic startup race. The sentinel must
 * see zero requests after the restart.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { EXT, launch } from "./firefox.mjs";
import { startMocks } from "./mock.mjs";

const XPI = process.env.SIGNED_XPI;

describe("startup protection across a real restart", { skip: !XPI && "set SIGNED_XPI to a signed .xpi", timeout: 300_000 }, () => {
  let m;
  let profile;
  before(async () => {
    m = await startMocks();
    profile = mkdtempSync(join(tmpdir(), "hedgehog-restart-"));
  });
  after(async () => {
    await m?.close();
    if (profile) rmSync(profile, { recursive: true, force: true });
  });

  // restore_on_demand=false: every restored tab loads immediately at startup,
  // which is the worst case for the startup race (lazy tabs make no requests).
  const prefs = {
    "browser.startup.page": 3,
    "browser.sessionstore.resume_from_crash": true,
    "browser.sessionstore.interval": 1000,
    "browser.sessionstore.restore_on_demand": false,
    "browser.sessionstore.restore_pinned_tabs_on_demand": false,
  };

  it("restored tabs never load directly while the extension starts", async () => {
    // Session 1: install permanently, open tabs (proxy off), turn on, quit.
    let s = await launch({ prefs, profile, install: XPI, temporary: false });
    const pages = ["/restore-a", "/restore-b", "/restore-c"];
    await s.driver.get(`http://site.test:8080${pages[0]}`);
    for (const p of pages.slice(1)) {
      await s.driver.switchTo().newWindow("tab");
      await s.driver.get(`http://site.test:8080${p}`);
    }
    await s.driver.switchTo().newWindow("tab");
    await s.driver.get(`${EXT}/ui/popup/index.html`);
    const r = await s.send({ type: "setIntent", on: true });
    // Finish on a site tab so the selected tab at restart is a site too
    await s.driver.switchTo().window((await s.driver.getAllWindowHandles())[0]);
    assert.equal(r.state.status, "blocked", "not logged in: should be blocked");
    await new Promise((res) => setTimeout(res, 2500)); // let session store flush
    await s.quit();

    const before = m.state.hits.length;

    // Session 2: same profile, session restore reloads the site.test tabs.
    s = await launch({ prefs, profile, install: null });
    await new Promise((res) => setTimeout(res, 8000));
    const handles = await s.driver.getAllWindowHandles();
    const urls = [];
    for (const h of handles) {
      await s.driver.switchTo().window(h);
      urls.push(await s.driver.getCurrentUrl());
    }
    const after = m.state.hits.slice(before);
    console.log(`  restored ${handles.length} tabs: ${urls.join(", ")}`);
    assert.ok(handles.length >= 3, `expected restored tabs, got ${urls.join(", ")}`);
    // Proof the restored tabs really tried to load and were stopped: they
    // must be on the blocked page, not silently sitting unloaded.
    const blocked = urls.filter((u) => u.startsWith(`${EXT}/ui/blocked/`));
    assert.ok(blocked.length >= 3, `restored tabs were not blocked (lazy restore?): ${urls.join(", ")}`);
    assert.deepEqual(after.filter((h) => !h.viaProxy), [], `DIRECT requests after restart: ${JSON.stringify(after)}`);
    // The extension is alive, still on, and still blocking
    await s.driver.get(`${EXT}/ui/popup/index.html`);
    const st = await s.state();
    assert.equal(st.intent.on, true);
    assert.equal(st.status, "blocked");
    await s.quit();
  });
});

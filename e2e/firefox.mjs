import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { download } from "geckodriver";
import { Builder } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";
import { HOSTS } from "./mock.mjs";

const ROOT = join(import.meta.dirname, "..");
const CACHE = join(import.meta.dirname, ".cache");
export const ADDON_ID = "pia-proxy-250c3dc5@unofficial";
export const UUID = "0d6b1f8e-5c1e-4b8a-9f00-e2e000000001";
export const EXT = `moz-extension://${UUID}`;

/**
 * Starts Firefox with the extension.
 * - default: fresh temp profile + temporary install of the e2e build
 * - { profile, install, temporary: false }: persistent profile dir and a permanent
 *   install of a signed .xpi (install: null = reuse what the profile already has)
 */
export async function launch({ headless = process.env.HEADFUL !== "1", profile, install, temporary = true, prefs: extraPrefs = {} } = {}) {
  if (install === undefined) {
    execFileSync(
      "npx",
      ["web-ext", "build", "--source-dir", "dist-e2e", "--artifacts-dir", CACHE, "--filename", "pia-e2e.zip", "--overwrite-dest"],
      { cwd: ROOT, stdio: "ignore" },
    );
    install = join(CACHE, "pia-e2e.zip");
  }
  const driverPath = await download(process.env.GECKODRIVER_VERSION ?? "0.37.1", CACHE);
  const opts = new firefox.Options();
  if (headless) opts.addArguments("-headless");
  if (profile) opts.addArguments("-profile", profile);
  opts.setAcceptInsecureCerts(true);
  const prefs = {
    "network.dns.localDomains": HOSTS.join(","),
    "extensions.webextensions.uuids": JSON.stringify({ [ADDON_ID]: UUID }),
    "network.captive-portal-service.enabled": false,
    "network.connectivity-service.enabled": false,
    "browser.safebrowsing.malware.enabled": false,
    "browser.safebrowsing.phishing.enabled": false,
    "datareporting.policy.dataSubmissionEnabled": false,
    "toolkit.telemetry.enabled": false,
    "browser.newtabpage.enabled": false,
    "network.http.speculative-parallel-limit": 0,
    "devtools.console.stdout.chrome": process.env.FF_CONSOLE === "1",
    "devtools.console.stdout.content": process.env.FF_CONSOLE === "1",
    "extensions.webextensions.log.level": process.env.FF_CONSOLE === "1" ? 0 : 60,
  };
  for (const [k, v] of Object.entries({ ...prefs, ...extraPrefs })) opts.setPreference(k, v);
  const driver = await new Builder()
    .forBrowser("firefox")
    .setFirefoxOptions(opts)
    .setFirefoxService(
      new firefox.ServiceBuilder(driverPath)
        .addArguments("--allow-system-access")
        .setStdio(process.env.FF_CONSOLE === "1" ? "inherit" : "ignore"),
    )
    .build();
  await driver.manage().setTimeouts({ pageLoad: 25_000, script: 30_000 });
  if (install) await driver.installAddon(install, temporary);
  return new Session(driver);
}

export class Session {
  constructor(driver) {
    this.driver = driver;
    /** Every login/alert dialog seen so far. Any prompt is a test failure. */
    this.prompts = [];
  }

  /** Opens the popup page in the current tab, so the extension can be driven through runtime messaging. */
  async openPopup() {
    await this.driver.get(`${EXT}/ui/popup/index.html`);
  }

  async send(req) {
    const url = await this.driver.getCurrentUrl();
    if (!url.startsWith(EXT)) await this.openPopup();
    return this.driver.executeAsyncScript(
      "const done = arguments[arguments.length - 1]; browser.runtime.sendMessage(arguments[0]).then(done, (e) => done({ ok: false, error: String(e) }));",
      req,
    );
  }

  async state() {
    return (await this.send({ type: "getState" })).state;
  }

  async waitFor(pred, what, ms = 30_000) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      last = await this.state();
      if (pred(last)) return last;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`timed out waiting for ${what}; last state: ${JSON.stringify({ status: last?.status, lastError: last?.lastError, region: last?.currentRegion?.id })}`);
  }

  /** Navigates a page; returns {ok, text}. A blocked request shows Firefox's error page or throws. */
  async visit(url) {
    try {
      await this.driver.get(url);
    } catch (e) {
      if (/UnexpectedAlertOpen|promptUserAndPass/.test(String(e))) this.prompts.push(String(e.message ?? e).slice(0, 200));
      return { ok: false, text: String(e.message ?? e).slice(0, 200) };
    }
    const cur = await this.driver.getCurrentUrl();
    const text = await this.driver.executeScript("return document.getElementById('ok')?.textContent ?? null");
    return { ok: text !== null, url: cur, text: String(text ?? cur) };
  }

  /** Returns the text of an open dialog (e.g. a proxy login prompt), dismissing it, or null. */
  async takePrompt() {
    try {
      const a = await this.driver.switchTo().alert();
      const text = await a.getText().catch(() => "(no text)");
      await a.dismiss().catch(() => undefined);
      return text || "(prompt)";
    } catch {
      return null;
    }
  }

  /** Reads a Firefox pref (chrome context). */
  async pref(name) {
    await this.driver.setContext("chrome");
    try {
      return await this.driver.executeScript(
        `const n = arguments[0]; const t = Services.prefs.getPrefType(n);
         return t === 128 ? Services.prefs.getBoolPref(n) : t === 64 ? Services.prefs.getIntPref(n) : t === 32 ? Services.prefs.getStringPref(n) : null;`,
        name,
      );
    } finally {
      await this.driver.setContext("content");
    }
  }

  async quit() {
    await this.driver.quit();
  }
}

/**
 * Browser-level leak protections and privacy extras, applied through the
 * `privacy` API. Firefox reverts everything an extension set when the
 * extension is disabled or removed. Every write is checked: if another
 * extension controls a setting, the user gets a warning, not a silent failure.
 */
import type { Settings } from "../core/types";

type Setting = browser.types.Setting;

async function apply(setting: Setting | undefined, value: unknown, label: string): Promise<string | null> {
  if (!setting) return `${label}: not supported by this Firefox`;
  try {
    // Firefox resolves to a boolean (false = not allowed); typings say void.
    const ok = (await (setting.set({ value }) as unknown as Promise<boolean>)) as boolean;
    if (ok) return null;
  } catch (e) {
    return `${label}: ${e instanceof Error ? e.message : String(e)}`;
  }
  const got = await setting.get({}).catch(() => null);
  if (got?.levelOfControl === "controlled_by_other_extensions") {
    return `${label} is controlled by another extension, so this protection is NOT active`;
  }
  return `${label}: could not be applied (${got?.levelOfControl ?? "unknown"})`;
}

async function clear(setting: Setting | undefined): Promise<void> {
  try {
    await setting?.clear({});
  } catch {
    /* not controlled by us */
  }
}

let geoScript: browser.contentScripts.RegisteredContentScript | null = null;

async function setGeolocationBlock(on: boolean): Promise<string | null> {
  if (on && !geoScript) {
    try {
      geoScript = await browser.contentScripts.register({
        matches: ["<all_urls>"],
        js: [{ file: "/geo-block.js" }],
        runAt: "document_start",
        allFrames: true,
        matchAboutBlank: true,
      });
    } catch (e) {
      return `Geolocation block failed: ${String(e)}`;
    }
  } else if (!on && geoScript) {
    await geoScript.unregister().catch(() => undefined);
    geoScript = null;
  }
  return null;
}

/** Applies the current configuration and returns user-facing warnings. */
export async function applyPrivacy(intentOn: boolean, s: Settings): Promise<string[]> {
  const net = browser.privacy.network;
  const web = browser.privacy.websites;
  const tasks: Array<Promise<string | null>> = [];

  if (intentOn) {
    tasks.push(apply(net.webRTCIPHandlingPolicy, "disable_non_proxied_udp", "WebRTC IP handling"));
    if (s.privacy.webrtc === "disable") tasks.push(apply(net.peerConnectionEnabled, false, "WebRTC"));
    else tasks.push(clear(net.peerConnectionEnabled).then(() => null));
    tasks.push(apply(net.networkPredictionEnabled, false, "DNS prefetch / speculative connections"));
  } else {
    tasks.push(clear(net.webRTCIPHandlingPolicy).then(() => null));
    tasks.push(clear(net.peerConnectionEnabled).then(() => null));
    tasks.push(clear(net.networkPredictionEnabled).then(() => null));
  }

  tasks.push(
    s.privacy.trackingProtection
      ? apply(web.trackingProtectionMode, "always", "Tracking protection")
      : clear(web.trackingProtectionMode).then(() => null),
  );
  tasks.push(
    s.privacy.blockHyperlinkAuditing
      ? apply(web.hyperlinkAuditingEnabled, false, "Hyperlink auditing")
      : clear(web.hyperlinkAuditingEnabled).then(() => null),
  );
  tasks.push(
    s.privacy.firstPartyIsolate
      ? apply(web.firstPartyIsolate, true, "First-party isolation")
      : clear(web.firstPartyIsolate).then(() => null),
  );
  tasks.push(setGeolocationBlock(s.privacy.blockGeolocation));

  const results = await Promise.all(tasks);
  return results.filter((w): w is string => !!w);
}

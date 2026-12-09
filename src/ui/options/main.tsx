import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { parseRule } from "../../core/hostmatch";
import type { Settings } from "../../core/types";
import { STATUS_TEXT, useBackground } from "../shared/hooks";

const lines = (t: string) => t.split("\n").map((l) => l.trim()).filter(Boolean);
const invalid = (rules: string[]) => rules.filter((r) => !r.startsWith("#") && !parseRule(r));

function RuleBox({ label, help, value, onChange }: { label: string; help: string; value: string; onChange: (v: string) => void }) {
  const bad = invalid(lines(value));
  return (
    <div>
      <strong>{label}</strong>
      <p class="small muted">{help}</p>
      <textarea rows={6} value={value} onInput={(e) => onChange(e.currentTarget.value)} spellcheck={false} />
      {bad.length > 0 && <div class="err small">Ignored (invalid): {bad.join(", ")}</div>}
    </div>
  );
}

function Options() {
  const { state, error, pending, call } = useBackground();
  const [draft, setDraft] = useState<Settings | null>(null);
  const [bypass, setBypass] = useState("");
  const [only, setOnly] = useState("");
  const [containers, setContainers] = useState<browser.contextualIdentities.ContextualIdentity[]>([]);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (state && !draft) {
      setDraft(state.settings);
      setBypass(state.settings.bypassRules.join("\n"));
      setOnly(state.settings.proxyOnlyRules.join("\n"));
    }
  }, [state]);
  useEffect(() => {
    browser.contextualIdentities?.query({}).then(setContainers, () => setContainers([]));
  }, []);

  if (!state || !draft) return <p class="muted">Loading…</p>;
  const set = (patch: Partial<Settings>) => {
    setSaved(false);
    setDraft({ ...draft, ...patch });
  };
  const setPriv = (patch: Partial<Settings["privacy"]>) => set({ privacy: { ...draft.privacy, ...patch } });

  const save = async () => {
    const ok = await call({ type: "saveSettings", settings: { ...draft, bypassRules: lines(bypass), proxyOnlyRules: lines(only) } });
    setSaved(ok);
  };

  return (
    <div>
      <h1>PIA Proxy (unofficial)</h1>
      <p class={`status s-${state.status}`}><span class="dot" /> {STATUS_TEXT[state.status]}{state.currentRegion ? ` · ${state.currentRegion.name}` : ""}</p>
      {state.warnings.map((w) => <div class="warn" key={w}>{w}</div>)}

      <section class="card">
        <h2>Kill switch</h2>
        <p class="small">
          Always on. While the proxy is switched on, a request goes through PIA, matches one of your bypass rules below, or is blocked.
          If PIA can't be reached, or a request is seen leaving outside the proxy, all traffic stops until a working proxy is confirmed.
          Switch the proxy off in the popup to browse directly.
        </p>
        <label class="row">
          <input type="checkbox" checked={draft.allowRegionFailover} onChange={(e) => set({ allowRegionFailover: e.currentTarget.checked })} />
          <span>If my chosen region is down, switch automatically to the next-fastest region<br />
            <span class="small muted">Turn this off if your exit country must never change. Traffic is then blocked instead.</span></span>
        </label>
      </section>

      <section class="card">
        <h2>Split tunneling</h2>
        <label class="row">
          <input type="checkbox" checked={draft.bypassLocal} onChange={(e) => set({ bypassLocal: e.currentTarget.checked })} />
          <span>Send local network traffic direct (localhost, 10/8, 172.16/12, 192.168/16, link-local, *.local)</span>
        </label>
        <RuleBox
          label="Always direct (bypass)"
          help="One per line. example.com covers its subdomains; =example.com matches only that exact host; *.example.com matches subdomains only. IPs and CIDR such as 203.0.113.0/24 are also accepted. Lines starting with # are comments."
          value={bypass}
          onChange={(v) => { setSaved(false); setBypass(v); }}
        />
        <p><strong>Mode</strong></p>
        <label class="row">
          <input type="radio" name="mode" checked={draft.mode === "proxy_all"} onChange={() => set({ mode: "proxy_all" })} />
          <span>Proxy everything except the bypass list (recommended)</span>
        </label>
        <label class="row">
          <input type="radio" name="mode" checked={draft.mode === "proxy_only_listed"} onChange={() => set({ mode: "proxy_only_listed" })} />
          <span>Proxy only the sites listed below; everything else goes direct<br />
            <span class="small muted">Weaker privacy: your real IP is exposed to every site that isn't listed.</span></span>
        </label>
        {draft.mode === "proxy_only_listed" && (
          <RuleBox label="Proxy only these" help="Same syntax as the bypass list." value={only} onChange={(v) => { setSaved(false); setOnly(v); }} />
        )}
        {containers.length > 0 && (
          <div>
            <p><strong>Containers</strong></p>
            <p class="small muted">Override routing for a whole Multi-Account Container.</p>
            {containers.map((c) => (
              <label class="row" key={c.cookieStoreId} style="align-items:center">
                <span style={`color:${c.colorCode};min-width:160px`}>■ {c.name}</span>
                <select
                  style="width:auto"
                  value={draft.containerRules[c.cookieStoreId] ?? "default"}
                  onChange={(e) => {
                    const v = e.currentTarget.value;
                    const cr = { ...draft.containerRules };
                    if (v === "default") delete cr[c.cookieStoreId];
                    else cr[c.cookieStoreId] = v as "proxy" | "direct";
                    set({ containerRules: cr });
                  }}
                >
                  <option value="default">Follow rules above</option>
                  <option value="proxy">Always proxy (ignore bypass list)</option>
                  <option value="direct">Always direct</option>
                </select>
              </label>
            ))}
          </div>
        )}
      </section>

      <section class="card">
        <h2>Leak protection</h2>
        <p class="small muted">Applied while the proxy is on. DNS prefetching and speculative connections are always disabled then, so DNS lookups never bypass the proxy.</p>
        <label class="row">
          <input type="radio" name="webrtc" checked={draft.privacy.webrtc === "proxy_only"} onChange={() => setPriv({ webrtc: "proxy_only" })} />
          <span>WebRTC: allow only proxied connections (recommended; video calls keep working over TCP)</span>
        </label>
        <label class="row">
          <input type="radio" name="webrtc" checked={draft.privacy.webrtc === "disable"} onChange={() => setPriv({ webrtc: "disable" })} />
          <span>WebRTC: disable completely (strongest; breaks video calls)</span>
        </label>
      </section>

      <section class="card">
        <h2>Privacy extras</h2>
        <label class="row"><input type="checkbox" checked={draft.privacy.trackingProtection} onChange={(e) => setPriv({ trackingProtection: e.currentTarget.checked })} />
          <span>Firefox tracking protection in all windows</span></label>
        <label class="row"><input type="checkbox" checked={draft.privacy.blockHyperlinkAuditing} onChange={(e) => setPriv({ blockHyperlinkAuditing: e.currentTarget.checked })} />
          <span>Block hyperlink auditing (&lt;a ping&gt;)</span></label>
        <label class="row"><input type="checkbox" checked={draft.privacy.firstPartyIsolate} onChange={(e) => setPriv({ firstPartyIsolate: e.currentTarget.checked })} />
          <span>First-party isolation <span class="small muted">(strong anti-tracking; can break some logins)</span></span></label>
        <label class="row"><input type="checkbox" checked={draft.privacy.blockGeolocation} onChange={(e) => setPriv({ blockGeolocation: e.currentTarget.checked })} />
          <span>Make sites always see geolocation as "denied" <span class="small muted">(stops the real location contradicting the proxy region)</span></span></label>
        <p class="small muted">
          User-agent spoofing is deliberately not offered: a rare spoofed user agent makes you easier to fingerprint, not harder.
          For stronger fingerprint resistance, set privacy.resistFingerprinting in about:config.
        </p>
      </section>

      <section class="card">
        <h2>Account</h2>
        <label class="row">
          <input type="checkbox" checked={draft.rememberPassword} onChange={(e) => set({ rememberPassword: e.currentTarget.checked })} />
          <span>Remember my password so expired sessions renew automatically<br />
            <span class="small muted">It is stored unencrypted in your Firefox profile. If this is off, sessions last about 24 hours, after which traffic is blocked until you log in again. Turning it off deletes the stored password.</span></span>
        </label>
      </section>

      <section class="card">
        <h2>Limits</h2>
        <ul class="small">
          <li>This is a browser proxy, not a VPN. Only Firefox web traffic is protected; other apps are not.</li>
          <li>Firefox's own requests that extensions cannot see (updates, add-on store, some telemetry) do not use the proxy.</li>
          <li>Private windows are protected only if the extension is allowed to "Run in Private Windows".</li>
        </ul>
      </section>

      {error && <div class="err">{error}</div>}
      <div style="position:sticky;bottom:0;padding:12px 0;background:var(--bg)">
        <button class="primary" disabled={pending} onClick={() => void save()}>Save settings</button>
        {saved && <span class="small muted" style="margin-left:12px">Saved.</span>}
      </div>
    </div>
  );
}

render(<Options />, document.getElementById("app")!);

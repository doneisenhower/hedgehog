import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { parseRule } from "../../core/hostmatch";
import type { LogEvent, Settings } from "../../core/types";
import { send } from "../../shared/messages";
import { validateSettings } from "../../storage/schema";
import { STATUS_FLAVOR, STATUS_TEXT, useBackground } from "../shared/hooks";
import { flag, sortRegions } from "../shared/regions";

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

function ActivityLog() {
  const [events, setEvents] = useState<LogEvent[]>([]);
  const load = () => void send({ type: "getEvents" }).then((r) => r.ok && setEvents(r.events ?? []));
  useEffect(() => {
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, []);
  const text = events.map((e) => `${new Date(e.t).toISOString()} ${e.level.toUpperCase()} ${e.msg}`).join("\n");
  return (
    <section class="card">
      <h2>📜 Activity</h2>
      <p class="small muted">The latest {events.length} events: connections, failovers, session renewals and blocks. Stored only in this Firefox profile.</p>
      <div class="log">
        {events.length === 0 && <div class="muted">Nothing yet.</div>}
        {[...events].reverse().map((e, i) => (
          <div key={i} class={`l-${e.level}`}>
            <span class="muted">{new Date(e.t).toLocaleString()}</span> {e.msg}
          </div>
        ))}
      </div>
      <p class="row-flex">
        <button class="small" onClick={() => void navigator.clipboard.writeText(text)}>Copy</button>
        <button class="small" onClick={() => void send({ type: "clearEvents" }).then(() => setEvents([]))}>Clear</button>
      </p>
    </section>
  );
}

function download(name: string, data: string) {
  const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Options() {
  const { state, error, pending, call } = useBackground();
  const [draft, setDraft] = useState<Settings | null>(null);
  const [bypass, setBypass] = useState("");
  const [only, setOnly] = useState("");
  const [containers, setContainers] = useState<browser.contextualIdentities.ContextualIdentity[]>([]);
  const [saved, setSaved] = useState(false);
  const [importMsg, setImportMsg] = useState<string | null>(null);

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

  if (!state || !draft) return <p class="muted">Waking the hedgehog…</p>;
  const regions = sortRegions(state.regions);
  const set = (patch: Partial<Settings>) => {
    setSaved(false);
    setDraft({ ...draft, ...patch });
  };
  const setPriv = (patch: Partial<Settings["privacy"]>) => set({ privacy: { ...draft.privacy, ...patch } });

  const save = async () => {
    // Favourites and the private-window dismissal are changed from the popup;
    // take them from live state so a stale draft here can't undo them.
    const ok = await call({
      type: "saveSettings",
      settings: {
        ...draft,
        bypassRules: lines(bypass),
        proxyOnlyRules: lines(only),
        favoriteRegions: state.settings.favoriteRegions,
        dismissPrivateWindowWarning: state.settings.dismissPrivateWindowWarning,
      },
    });
    setSaved(ok);
  };

  return (
    <div>
      <div class={`brand s-${state.status}`} style="border-radius:var(--radius);margin-bottom:12px">
        <img src={`/icons/${state.status === "off" ? "hedgehog-off" : state.status === "blocked" ? "hedgehog-curled" : "hedgehog"}.svg`} alt="" style="width:56px;height:56px" />
        <div>
          <div class="title" style="font-size:22px">Hedgehog</div>
          <div class="sub">
            {STATUS_TEXT[state.status]}
            {state.currentRegion ? ` · ${flag(state.currentRegion.iso)} ${state.currentRegion.name}` : ""} · {STATUS_FLAVOR[state.status]}
          </div>
        </div>
      </div>
      <p class="small muted">Unofficial fail-closed client for Private Internet Access HTTPS proxies. Not affiliated with PIA.</p>
      {state.privateWindowsUnprotected && (
        <div class="warn row-flex">
          <span style="flex:1">
            Private windows are NOT protected: allow this extension to "Run in Private Windows" in about:addons.
            {state.settings.dismissPrivateWindowWarning && <span class="muted"> (This warning is hidden in the popup.)</span>}
          </span>
          {state.settings.dismissPrivateWindowWarning && (
            <button
              class="small"
              onClick={() => {
                const next = { ...draft, dismissPrivateWindowWarning: false };
                setDraft(next);
                void call({ type: "saveSettings", settings: { ...state.settings, dismissPrivateWindowWarning: false } });
              }}
            >
              Show in popup again
            </button>
          )}
        </div>
      )}
      {state.warnings.map((w) => <div class="warn" key={w}>{w}</div>)}

      <section class="card">
        <h2>🛡️ Kill switch</h2>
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
        <h2>🌿 Split tunneling</h2>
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
            <p class="small muted">Override routing for a whole Multi-Account Container, or send it through its own region (e.g. "Shopping" via the UK). A container pinned to a region is blocked, never sent direct, if that region is unavailable.</p>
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
                    else cr[c.cookieStoreId] = v as Settings["containerRules"][string];
                    set({ containerRules: cr });
                  }}
                >
                  <option value="default">Follow rules above</option>
                  <option value="proxy">Always proxy (ignore bypass list)</option>
                  <option value="direct">Always direct</option>
                  {regions.length > 0 && (
                    <optgroup label="Always via region">
                      {regions.map((r) => (
                        <option value={`region:${r.id}`} key={r.id}>{flag(r.iso)} {r.name}</option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </label>
            ))}
          </div>
        )}
      </section>

      <section class="card">
        <h2>💧 Leak protection</h2>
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
        <h2>🍃 Privacy extras</h2>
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
        <h2>🔑 Account</h2>
        <label class="row">
          <input type="checkbox" checked={draft.rememberPassword} onChange={(e) => set({ rememberPassword: e.currentTarget.checked })} />
          <span>Remember my password so expired sessions renew automatically<br />
            <span class="small muted">It is stored unencrypted in your Firefox profile. If this is off, sessions last about 24 hours, after which traffic is blocked until you log in again. Turning it off deletes the stored password.</span></span>
        </label>
      </section>

      <section class="card">
        <h2>⌨️ Shortcut</h2>
        <p class="small">Press <span class="chip">Alt+Shift+H</span> to turn Hedgehog on or off. To change it, go to about:addons → ⚙️ → Manage Extension Shortcuts.</p>
      </section>

      <section class="card">
        <h2>📦 Backup</h2>
        <p class="small muted">Export your settings (rules, containers, favourites, privacy options) to a file, or import them on another install. Your login is never included.</p>
        <p class="row-flex">
          <button onClick={() => download(`hedgehog-settings-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ hedgehogSettings: 1, settings: state.settings }, null, 2))}>
            Export settings
          </button>
          <label class="row" style="margin:0">
            <span class="small" style="align-self:center">Import:</span>
            <input
              type="file"
              accept="application/json,.json"
              onChange={async (e) => {
                const f = e.currentTarget.files?.[0];
                if (!f) return;
                try {
                  const raw = JSON.parse(await f.text());
                  const imported = validateSettings(raw?.settings ?? raw);
                  setDraft(imported);
                  setBypass(imported.bypassRules.join("\n"));
                  setOnly(imported.proxyOnlyRules.join("\n"));
                  setSaved(false);
                  setImportMsg("Imported. Review below, then press Save settings.");
                } catch {
                  setImportMsg("That file isn't a valid settings export.");
                }
              }}
            />
          </label>
        </p>
        {importMsg && <div class="info small">{importMsg}</div>}
      </section>

      <ActivityLog />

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

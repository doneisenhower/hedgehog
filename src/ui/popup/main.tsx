import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { send } from "../../shared/messages";
import type { UiState } from "../../shared/messages";
import { STATUS_FLAVOR, STATUS_TEXT, useBackground } from "../shared/hooks";
import { flag, latencyClass, latencyText, sortRegions } from "../shared/regions";

/**
 * The popup closes whenever focus leaves it (e.g. to copy from a password
 * manager), so the login form keeps a draft. It lives in storage.session:
 * in memory only, never on disk, gone when Firefox closes. It is also dropped
 * after DRAFT_TTL_MS or a successful login.
 */
const DRAFT_KEY = "loginDraft";
const DRAFT_TTL_MS = 5 * 60_000;
interface Draft {
  username: string;
  password: string;
  remember: boolean;
  at: number;
}

function Login({ call, pending }: { call: ReturnType<typeof useBackground>["call"]; pending: boolean }) {
  const [username, setU] = useState("");
  const [password, setP] = useState("");
  const [remember, setR] = useState(true);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    void browser.storage.session
      .get(DRAFT_KEY)
      .then((r) => {
        const d = r[DRAFT_KEY] as Draft | undefined;
        if (d && Date.now() - d.at < DRAFT_TTL_MS) {
          // Never overwrite what was typed before the draft finished loading.
          if (typeof d.username === "string") setU((cur) => cur || d.username);
          if (typeof d.password === "string") setP((cur) => cur || d.password);
          setR(d.remember !== false);
        } else if (d) {
          void browser.storage.session.remove(DRAFT_KEY);
        }
      })
      .catch(() => undefined)
      .finally(() => setLoaded(true));
  }, []);

  useEffect(() => {
    if (!loaded) return; // don't overwrite the draft before it has been read
    if (!username && !password) {
      void browser.storage.session.remove(DRAFT_KEY).catch(() => undefined);
      return;
    }
    const draft: Draft = { username, password, remember, at: Date.now() };
    void browser.storage.session.set({ [DRAFT_KEY]: draft }).catch(() => undefined);
  }, [username, password, remember, loaded]);

  return (
    <form
      class="card"
      onSubmit={(e) => {
        e.preventDefault();
        void call({ type: "login", username, password, remember }).then((ok) => {
          if (ok) {
            setP("");
            void browser.storage.session.remove(DRAFT_KEY).catch(() => undefined);
          }
        });
      }}
    >
      <h2>🔑 Log in to Private Internet Access</h2>
      <p><input type="text" placeholder="Username (p1234567)" autocomplete="username" value={username} onInput={(e) => setU(e.currentTarget.value)} required /></p>
      <p><input type="password" placeholder="Password" autocomplete="current-password" value={password} onInput={(e) => setP(e.currentTarget.value)} required /></p>
      <label class="row small">
        <input type="checkbox" checked={remember} onChange={(e) => setR(e.currentTarget.checked)} />
        <span>Remember password, so expired sessions renew automatically. It is stored unencrypted in the Firefox profile.</span>
      </label>
      <button class="primary" disabled={pending} type="submit">{pending ? "Logging in…" : "Log in"}</button>
    </form>
  );
}

type Call = ReturnType<typeof useBackground>["call"];

function RegionPicker({ s, call, pending }: { s: UiState; call: Call; pending: boolean }) {
  const favs = s.settings.favoriteRegions;
  const regions = sortRegions(s.regions);
  const favRegions = regions.filter((r) => favs.includes(r.id));
  const label = (id: string, name: string, iso: string) => {
    const l = latencyText(s.latency[id]);
    return `${flag(iso)}  ${name}${l ? ` · ${l}` : ""}`;
  };
  const selected = s.intent.region;
  const isFav = favs.includes(selected);
  const toggleFav = () => {
    const next = isFav ? favs.filter((f) => f !== selected) : [...favs, selected];
    void call({ type: "saveSettings", settings: { ...s.settings, favoriteRegions: next } });
  };
  return (
    <div class="card">
      <div class="row-flex" style="justify-content:space-between;margin-bottom:6px">
        <strong>Region</strong>
        {selected !== "auto" && (
          <button class="star" title={isFav ? "Remove from favourites" : "Add to favourites"} onClick={toggleFav} disabled={pending}>
            {isFav ? "★" : "☆"}
          </button>
        )}
      </div>
      <select aria-label="Region" value={selected} disabled={pending} onChange={(e) => void call({ type: "setIntent", on: s.intent.on, region: e.currentTarget.value })}>
        <option value="auto">⚡  Automatic (fastest)</option>
        {favRegions.length > 0 && (
          <optgroup label="★ Favourites">
            {favRegions.map((r) => <option value={r.id} key={`f-${r.id}`}>{label(r.id, r.name, r.iso)}</option>)}
          </optgroup>
        )}
        <optgroup label="All regions">
          {regions.filter((r) => !favs.includes(r.id)).map((r) => <option value={r.id} key={r.id}>{label(r.id, r.name, r.iso)}</option>)}
        </optgroup>
      </select>
      <div class="row-flex" style="margin-top:10px;justify-content:space-between">
        <button class="small" disabled={pending} onClick={() => void call({ type: "refreshLatency" })}>📡 Measure latency</button>
        {s.intent.on && <button class="small" disabled={pending || s.busy} onClick={() => void call({ type: "reconnect" })}>🔄 Reconnect</button>}
      </div>
    </div>
  );
}

/** Why the active tab bypasses the proxy, if it does. Re-checked when state changes. */
function useTabBypass(dep: unknown): string | null {
  const [reason, setReason] = useState<string | null>(null);
  useEffect(() => {
    void browser.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
      if (tab?.id === undefined) return setReason(null);
      const r = await send({ type: "tabBypass", tabId: tab.id });
      setReason(r.ok ? (r.tabBypass ?? null) : null);
    });
  }, [dep]);
  return reason;
}

const PowerIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke-width="2.4" stroke-linecap="round"><path d="M12 3v8" /><path d="M6.3 7.3a8 8 0 1 0 11.4 0" /></svg>
);

function Popup() {
  const { state: s, error, pending, call } = useBackground();
  const bypass = useTabBypass(s);
  if (!s) return <div style="padding:16px" class="muted">Waking the hedgehog…</div>;
  const icon = s.status === "off" ? "hedgehog-off" : s.status === "blocked" ? "hedgehog-curled" : "hedgehog";
  const where =
    s.currentRegion && (s.status === "connected" || s.status === "degraded")
      ? `${flag(s.currentRegion.iso)} ${s.currentRegion.name} · ${s.exitIp ?? "?"}`
      : null;
  const powerClass = s.status === "connected" || s.status === "degraded" ? "on" : s.status === "connecting" ? "connecting" : s.status === "blocked" ? "blocked" : "";
  const lat = s.currentRegion ? s.latency[s.currentRegion.id] : undefined;
  return (
    <div>
      <div class={`brand s-${s.status}`}>
        <img src={`/icons/${icon}.svg`} alt="" />
        <div style="flex:1">
          <div class="title">Hedgehog</div>
          <div class="sub">{s.loggedIn ? `Signed in as ${s.username}` : "Not signed in"}</div>
        </div>
      </div>

      <div class="power-wrap">
        <button
          class={`power ${powerClass}`}
          aria-label={s.intent.on ? "Turn protection off" : "Turn protection on"}
          aria-pressed={s.intent.on}
          title={s.intent.on ? "Turn off (Alt+Shift+H)" : "Turn on (Alt+Shift+H)"}
          disabled={pending}
          onClick={() => void call({ type: "setIntent", on: !s.intent.on })}
        >
          <PowerIcon />
        </button>
        <div class="status-text">{STATUS_TEXT[s.status]}</div>
        <div class="status-sub">{STATUS_FLAVOR[s.status]}</div>
        {where && (
          <div style="margin-top:6px" class="chip">
            {where}
            {lat !== undefined && <span class={latencyClass(lat)}> · {latencyText(lat)}</span>}
          </div>
        )}
      </div>

      <div style="padding:0 14px">
        {s.lastError && s.intent.on && <div class={s.status === "blocked" ? "err small" : "warn small"}>{s.lastError}</div>}
        {bypass && (
          <div class="info small">
            <strong>🚪 This tab goes direct</strong> ({bypass}). This site sees your real IP; other tabs are unaffected.
          </div>
        )}
        {error && <div class="err small">{error}</div>}
        {s.intent.on && s.showPrivateWindowWarning && (
          <div class="warn small row-flex" style="align-items:flex-start">
            <span style="flex:1">
              ⚠️ Private windows are NOT protected: allow this extension to "Run in Private Windows" in about:addons.
            </span>
            <button
              class="ghost small"
              style="padding:0 4px;line-height:1"
              title="Dismiss (you can bring it back in Settings)"
              aria-label="Dismiss warning"
              disabled={pending}
              onClick={() => void call({ type: "saveSettings", settings: { ...s.settings, dismissPrivateWindowWarning: true } })}
            >
              ✕
            </button>
          </div>
        )}
        {s.intent.on && s.warnings.map((w) => <div class="warn small" key={w}>⚠️ {w}</div>)}
        {!s.loggedIn && <Login call={call} pending={pending} />}
        {s.loggedIn && <RegionPicker s={s} call={call} pending={pending} />}
      </div>
      <div class="footer">
        <a href="#" class="small" onClick={(e) => { e.preventDefault(); void browser.runtime.openOptionsPage(); window.close(); }}>⚙️ Settings &amp; activity</a>
        {s.loggedIn && <button class="small ghost" onClick={() => void call({ type: "logout" })}>Log out</button>}
      </div>
    </div>
  );
}

render(<Popup />, document.getElementById("app")!);

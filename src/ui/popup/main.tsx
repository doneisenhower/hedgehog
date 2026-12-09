import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { send } from "../../shared/messages";
import type { UiState } from "../../shared/messages";
import { STATUS_TEXT, useBackground } from "../shared/hooks";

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
      <strong>Log in to PIA</strong>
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

function RegionPicker({ s, call, pending }: { s: UiState; call: ReturnType<typeof useBackground>["call"]; pending: boolean }) {
  const fmt = (id: string) => {
    const l = s.latency[id];
    return l === undefined ? "" : l === null ? " (unreachable)" : ` (${l} ms)`;
  };
  const sorted = [...s.regions].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div class="card">
      <label class="small muted" for="region">Region</label>
      <select id="region" value={s.intent.region} disabled={pending} onChange={(e) => void call({ type: "setIntent", on: s.intent.on, region: e.currentTarget.value })}>
        <option value="auto">Automatic (fastest)</option>
        {sorted.map((r) => <option value={r.id} key={r.id}>{r.name}{fmt(r.id)}</option>)}
      </select>
      <div style="display:flex;gap:8px;margin-top:8px">
        <button disabled={pending} onClick={() => void call({ type: "refreshLatency" })}>Measure latency</button>
        {s.intent.on && <button disabled={pending || s.busy} onClick={() => void call({ type: "reconnect" })}>Reconnect</button>}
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

function Popup() {
  const { state: s, error, pending, call } = useBackground();
  const bypass = useTabBypass(s);
  if (!s) return <div style="padding:16px" class="muted">Loading…</div>;
  return (
    <div style="padding:12px">
      <div class={`status s-${s.status}`}>
        <span class="dot" />
        <div>
          <div><strong>{STATUS_TEXT[s.status]}</strong></div>
          <div class="small muted">
            {s.currentRegion && (s.status === "connected" || s.status === "degraded") ? `${s.currentRegion.name} · exit ${s.exitIp ?? "?"}` : s.loggedIn ? `Logged in as ${s.username}` : "Not logged in"}
          </div>
        </div>
        <input
          type="checkbox"
          class="switch"
          aria-label="Proxy on/off"
          checked={s.intent.on}
          disabled={pending}
          onChange={(e) => void call({ type: "setIntent", on: e.currentTarget.checked })}
        />
      </div>
      {s.lastError && s.intent.on && <div class={s.status === "blocked" ? "err small" : "warn small"}>{s.lastError}</div>}
      {bypass && (
        <div class="warn small" style="border-color:#2563eb;background:color-mix(in srgb,#2563eb 12%,transparent)">
          <strong>This tab goes direct</strong> ({bypass}). This site sees your real IP; other tabs are unaffected.
        </div>
      )}
      {error && <div class="err small">{error}</div>}
      {s.intent.on && s.warnings.map((w) => <div class="warn small" key={w}>{w}</div>)}
      {!s.loggedIn && <Login call={call} pending={pending} />}
      {s.loggedIn && <RegionPicker s={s} call={call} pending={pending} />}
      <div style="display:flex;justify-content:space-between;align-items:center">
        <a href="#" class="small" onClick={(e) => { e.preventDefault(); void browser.runtime.openOptionsPage(); window.close(); }}>Settings</a>
        {s.loggedIn && <button class="small" onClick={() => void call({ type: "logout" })}>Log out</button>}
      </div>
    </div>
  );
}

render(<Popup />, document.getElementById("app")!);

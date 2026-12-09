/**
 * Shown in place of a page whose navigation the kill switch blocked. This page
 * is web-accessible (required for the redirect), so it must stay harmless if
 * a website frames it: it only displays status, retries the navigation (http/https
 * only), and offers no control that weakens protection.
 */
import { render } from "preact";
import { useEffect } from "preact/hooks";
import { STATUS_TEXT, useBackground } from "../shared/hooks";

function target(): string | null {
  const raw = new URLSearchParams(location.search).get("url");
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function Blocked() {
  const { state, pending, call } = useBackground();
  const url = target();
  const routable = state?.status === "connected" || state?.status === "degraded" || state?.status === "off";

  useEffect(() => {
    if (routable && url && window.top === window) location.replace(url);
  }, [routable]);

  return (
    <div class="card" style="text-align:center;padding:28px">
      <img src="/icons/hedgehog-curled.svg" alt="" style="width:110px;height:110px" />
      <h1 style="margin:8px 0 4px">Curled up to protect your IP</h1>
      <p class="muted" style="margin-top:0">Hedgehog's kill switch stopped this page loading.</p>
      <p style="text-align:left">
        There's no verified connection to Private Internet Access right now, so nothing is allowed out.
        The page will load by itself as soon as the connection is back.
      </p>
      {url && <p class="small muted" style="word-break:break-all">{url}</p>}
      {state && (
        <p class={`status s-${state.status}`} style="justify-content:center"><span class="dot" /> {STATUS_TEXT[state.status]}</p>
      )}
      {state?.lastError && <div class="warn small">{state.lastError}</div>}
      <p style="display:flex;gap:8px;justify-content:center">
        <button class="primary" disabled={pending || !state?.intent.on} onClick={() => void call({ type: "reconnect" })}>Retry connection</button>
        <button onClick={() => void browser.runtime.openOptionsPage()}>Settings</button>
      </p>
      <p class="small muted">To browse without protection, turn Hedgehog off from the toolbar button.</p>
    </div>
  );
}

render(<Blocked />, document.getElementById("app")!);

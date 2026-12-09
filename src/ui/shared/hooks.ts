import { useEffect, useState } from "preact/hooks";
import { send, type Request, type StateBroadcast, type UiState } from "../../shared/messages";

/** Live view of background state, plus a request helper that surfaces errors. */
export function useBackground() {
  const [state, setState] = useState<UiState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const onMsg = (m: unknown) => {
      if ((m as StateBroadcast)?.type === "state") setState((m as StateBroadcast).state);
    };
    browser.runtime.onMessage.addListener(onMsg);
    void send({ type: "getState" }).then((r) => r.state && setState(r.state));
    return () => browser.runtime.onMessage.removeListener(onMsg);
  }, []);

  const call = async (req: Request): Promise<boolean> => {
    setPending(true);
    setError(null);
    try {
      const r = await send(req);
      if (r.state) setState(r.state);
      if (!r.ok) setError(r.error);
      return r.ok;
    } catch (e) {
      setError(String(e));
      return false;
    } finally {
      setPending(false);
    }
  };
  return { state, error, pending, call };
}

export const STATUS_TEXT: Record<UiState["status"], string> = {
  off: "Off: traffic goes direct",
  connecting: "Connecting… (traffic held)",
  connected: "Protected",
  degraded: "Checking connection…",
  blocked: "Blocked: kill switch engaged",
};

/** A bit of personality under the plain status. */
export const STATUS_FLAVOR: Record<UiState["status"], string> = {
  off: "Napping. Sites see your real IP.",
  connecting: "Sniffing out a safe path…",
  connected: "Spines up. Your IP is hidden.",
  degraded: "Something rustled; checking the burrow…",
  blocked: "Curled up tight: nothing gets out.",
};

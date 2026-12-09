/**
 * Connection status state machine. Pure: the controller feeds events in and
 * performs side effects based on the resulting state. `status` changes
 * nowhere else.
 */
import type { Status } from "./types";

export type StatusEvent =
  | { type: "INTENT_ON" }
  | { type: "INTENT_OFF" }
  /** Health probe through the candidate/active proxy confirmed PIA egress. */
  | { type: "PROBE_OK" }
  /** A proxy error, failed probe, or rejected auth was observed. */
  | { type: "FAILURE" }
  /** The probe reached the status endpoint but PIA says traffic did NOT come via PIA. */
  | { type: "LEAK_DETECTED" }
  /** User picked a different region: stop using the old one until the new one validates. */
  | { type: "REGION_CHANGE" }
  /** Controller is attempting a (re)connect. */
  | { type: "RECONNECT" }
  /** Recovery ladder exhausted. */
  | { type: "GIVE_UP" };

export function nextStatus(cur: Status, ev: StatusEvent): Status {
  if (ev.type === "INTENT_OFF") return "off";
  if (cur === "off") return ev.type === "INTENT_ON" ? "connecting" : "off";

  switch (ev.type) {
    case "INTENT_ON":
      return cur === "blocked" ? "connecting" : cur;
    case "PROBE_OK":
      return "connected";
    case "FAILURE":
      // A connected session that fails keeps routing via the proxy while we
      // investigate. Connecting and blocked states stay closed.
      return cur === "connected" ? "degraded" : cur;
    case "LEAK_DETECTED":
      return "blocked";
    case "RECONNECT":
      // From degraded we keep routing to the old proxy until the new one is
      // validated; from blocked we move to connecting (requests are held).
      return cur === "blocked" ? "connecting" : cur;
    case "REGION_CHANGE":
      return "connecting";
    case "GIVE_UP":
      return "blocked";
  }
}

/** True when user traffic may be sent to `proxy` (as opposed to held/blocked). */
export function routesTraffic(s: Status): boolean {
  return s === "connected" || s === "degraded";
}

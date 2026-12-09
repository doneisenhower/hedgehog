import { describe, expect, it } from "vitest";
import { nextStatus, routesTraffic, type StatusEvent } from "../src/core/state";
import type { Status } from "../src/core/types";

const ALL: Status[] = ["off", "connecting", "connected", "degraded", "blocked"];
const EVENTS: StatusEvent["type"][] = ["INTENT_ON", "INTENT_OFF", "PROBE_OK", "FAILURE", "LEAK_DETECTED", "RECONNECT", "REGION_CHANGE", "GIVE_UP"];

describe("status machine", () => {
  it("happy path", () => {
    let s: Status = "off";
    s = nextStatus(s, { type: "INTENT_ON" });
    expect(s).toBe("connecting");
    expect(routesTraffic(s)).toBe(false);
    s = nextStatus(s, { type: "PROBE_OK" });
    expect(s).toBe("connected");
    s = nextStatus(s, { type: "FAILURE" });
    expect(s).toBe("degraded");
    s = nextStatus(s, { type: "GIVE_UP" });
    expect(s).toBe("blocked");
    expect(routesTraffic(s)).toBe(false);
    s = nextStatus(s, { type: "RECONNECT" });
    expect(s).toBe("connecting");
  });
  it("INTENT_OFF always goes off; off ignores everything but INTENT_ON", () => {
    for (const s of ALL) expect(nextStatus(s, { type: "INTENT_OFF" })).toBe("off");
    for (const e of EVENTS) if (e !== "INTENT_ON" && e !== "INTENT_OFF") expect(nextStatus("off", { type: e } as StatusEvent)).toBe("off");
  });
  it("leak detection always blocks (unless off)", () => {
    for (const s of ALL.filter((x) => x !== "off")) expect(nextStatus(s, { type: "LEAK_DETECTED" })).toBe("blocked");
  });
  it("failure never opens a closed state", () => {
    expect(nextStatus("connecting", { type: "FAILURE" })).toBe("connecting");
    expect(nextStatus("blocked", { type: "FAILURE" })).toBe("blocked");
  });
});

import type { Intent, Region, Settings, Status } from "../core/types";

export interface UiState {
  status: Status;
  intent: Intent;
  loggedIn: boolean;
  username: string | null;
  regions: Region[];
  latency: Record<string, number | null>;
  currentRegion: Region | null;
  exitIp: string | null;
  lastError: string | null;
  warnings: string[];
  settings: Settings;
  busy: boolean;
}

export type Request =
  | { type: "getState" }
  | { type: "setIntent"; on: boolean; region?: string }
  | { type: "login"; username: string; password: string; remember: boolean }
  | { type: "logout" }
  | { type: "saveSettings"; settings: Settings }
  | { type: "refreshLatency" }
  | { type: "reconnect" }
  | { type: "tabBypass"; tabId: number };

export type Response =
  | { ok: true; state: UiState; tabBypass?: string | null }
  | { ok: false; error: string; state?: UiState };

export interface StateBroadcast {
  type: "state";
  state: UiState;
}

export async function send(req: Request): Promise<Response> {
  return (await browser.runtime.sendMessage(req)) as Response;
}

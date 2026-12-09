import type { Region } from "../../core/types";

/** 🇩🇪-style flag from an ISO country code (falls back to a globe). */
export function flag(iso: string): string {
  if (!/^[A-Z]{2}$/.test(iso)) return "🌐";
  return String.fromCodePoint(...[...iso].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

export function latencyText(ms: number | null | undefined): string {
  return ms === undefined ? "" : ms === null ? "unreachable" : `${ms} ms`;
}

export function latencyClass(ms: number | null | undefined): string {
  if (ms === undefined) return "";
  if (ms === null || ms > 250) return "lat-bad";
  return ms > 120 ? "lat-ok" : "lat-good";
}

export function sortRegions(regions: Region[]): Region[] {
  return [...regions].sort((a, b) => a.name.localeCompare(b.name));
}

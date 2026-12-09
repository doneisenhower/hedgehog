import type { Region } from "../core/types";
import { fetchWithTimeout } from "../pia/api";

/**
 * Round-trip estimate to a proxy host. The router sends these requests direct
 * (latency-probe exemption): they only reach PIA's own proxy hosts, which see
 * our real IP anyway when we connect. A warm second request approximates one
 * RTT. Only an HTTP response counts; any error means unreachable.
 */
export async function measure(region: Region, timeoutMs = 4000): Promise<number | null> {
  const url = `https://${region.host}${region.port === 443 ? "" : `:${region.port}`}/`;
  try {
    await fetchWithTimeout(url, { method: "HEAD" }, timeoutMs);
    const t0 = performance.now();
    await fetchWithTimeout(url, { method: "HEAD" }, timeoutMs);
    return Math.max(1, Math.round(performance.now() - t0));
  } catch {
    return null;
  }
}

export async function measureAll(
  regions: readonly Region[],
  concurrency = 6,
): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  let i = 0;
  const worker = async () => {
    while (i < regions.length) {
      const r = regions[i++]!;
      out[r.id] = await measure(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, regions.length) }, worker));
  return out;
}

/** Regions ordered for failover: by latency, unreachable last, then by name. */
export function rankRegions(regions: readonly Region[], latency: Record<string, number | null>): Region[] {
  const score = (r: Region) => latency[r.id] ?? Number.POSITIVE_INFINITY;
  return [...regions].sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name));
}

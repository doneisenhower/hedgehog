import { validate, type Persisted } from "./schema";

const KEYS: Array<keyof Persisted> = ["schemaVersion", "settings", "intent", "auth", "regionCache", "latency", "events"];

export async function load(): Promise<Persisted> {
  let raw: Record<string, unknown> = {};
  try {
    raw = (await browser.storage.local.get(KEYS)) as Record<string, unknown>;
  } catch (e) {
    console.error("storage read failed; using defaults", e);
  }
  return validate(raw);
}

/** Serialised writes: a later save cannot be overtaken by an earlier one. */
let chain: Promise<void> = Promise.resolve();
export function save(patch: Partial<Persisted>): Promise<void> {
  chain = chain
    .then(() => browser.storage.local.set(patch as Record<string, unknown>))
    .catch((e) => console.error("storage write failed", e));
  return chain;
}

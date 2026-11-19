import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_PRICE_CATALOG_URL,
  parsePriceCatalog,
  type PriceCatalog,
} from "../src/providers/price-catalog.ts";

export const SNAPSHOT_PROVIDERS = ["opencode-go", "opencode", "deepseek", "openrouter", "anthropic"] as const;
const MIN_REQUIRED_PROVIDERS = 3;
const OUT_PATH = join(import.meta.dir, "..", "src", "providers", "price-snapshot.json");

export function selectSnapshotProviders(catalog: PriceCatalog): { snapshot: PriceCatalog; present: string[] } {
  const snapshot: PriceCatalog = {};
  const present: string[] = [];
  for (const id of SNAPSHOT_PROVIDERS) {
    if (Object.hasOwn(catalog, id)) {
      snapshot[id] = catalog[id]!;
      present.push(id);
    }
  }
  return { snapshot, present };
}

export async function updatePriceSnapshot(
  fetchImpl: typeof fetch = globalThis.fetch,
  url: string = DEFAULT_PRICE_CATALOG_URL,
  outPath: string = OUT_PATH,
): Promise<{ outPath: string; bytes: number; providers: string[] }> {
  const res = await fetchImpl(url, { method: "GET" });
  if (!res.ok) {
    throw new Error(`failed to fetch price catalog: HTTP ${res.status}`);
  }
  const raw: unknown = await res.json();
  const parsed = parsePriceCatalog(raw);
  if (!parsed) {
    throw new Error("refusing to write snapshot: catalog body did not parse");
  }
  const { snapshot, present } = selectSnapshotProviders(parsed);
  if (present.length < MIN_REQUIRED_PROVIDERS) {
    throw new Error(
      `refusing to write snapshot: only ${present.length} of ${SNAPSHOT_PROVIDERS.length} required providers present (${present.join(", ")})`,
    );
  }
  const json = JSON.stringify(snapshot) + "\n";
  writeFileSync(outPath, json, "utf8");
  return { outPath, bytes: Buffer.byteLength(json, "utf8"), providers: present };
}

if (import.meta.main) {
  const result = await updatePriceSnapshot();
  console.log(`wrote ${result.outPath} (${result.bytes} bytes, providers: ${result.providers.join(", ")})`);
}

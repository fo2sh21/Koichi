import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const baseline = {
  taken_at: new Date().toISOString(),
  machine: {
    platform: process.platform,
    arch: process.arch,
  },
  runtime: {
    bun: Bun.version,
    sqlite_fts5: checkFts5(),
  },
  cold_start_ms: measureColdStartMs(),
  empty_suite_ms: measureEmptySuiteMs(),
  schema_hash: await hashFile(new URL("../src/core/schema.sql", import.meta.url)),
};

function checkFts5(): string {
  try {
    const { Database } = require("bun:sqlite");
    const db = new (Database as any)(":memory:");
    db.exec("CREATE VIRTUAL TABLE t USING fts5(x);");
    db.exec("INSERT INTO t VALUES ('the quick brown fox'), ('lazy dog sleeps'), ('brown dog barks');");
    const rows = db.query("SELECT x, rank FROM t WHERE t MATCH 'brown' ORDER BY rank;").all() as unknown[];
    if (rows.length !== 2) throw new Error(`expected 2 BM25 hits, got ${rows.length}`);
    return "available";
  } catch (e) {
    return `missing: ${String(e)}`;
  }
}

function measureColdStartMs(): number {
  const t0 = performance.now();
  const p = Bun.spawnSync([process.execPath, "-e", ""]);
  if (p.exitCode !== 0) throw new Error("cold-start probe failed");
  return performance.now() - t0;
}

function measureEmptySuiteMs(): number {
  const t0 = performance.now();
  const harnessRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const p = Bun.spawnSync([process.execPath, "test", "--cwd", harnessRoot], {
    stdout: "ignore",
    stderr: "ignore",
  });
  if (p.exitCode !== 0) throw new Error("empty-suite probe failed (suite must be green for baseline)");
  return performance.now() - t0;
}

async function hashFile(url: URL): Promise<string> {
  const data = await Bun.file(url).arrayBuffer();
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

await Bun.write(new URL("./baseline.json", import.meta.url), JSON.stringify(baseline, null, 2));
console.log(JSON.stringify(baseline, null, 2));

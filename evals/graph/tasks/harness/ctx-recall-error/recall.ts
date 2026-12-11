import { createHmac } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const TABLE_WORDS = [
  "ledger",
  "waypoint",
  "beacon",
  "parcel",
  "ridge",
  "inlet",
  "cove",
  "meadow",
  "quarry",
  "turbine",
  "anvil",
  "grove",
  "dune",
  "harbor",
  "summit",
  "voucher",
  "toll",
  "relay",
  "basin",
  "spire",
];

const COLUMN_WORDS = [
  "settled",
  "archived",
  "purged",
  "sealed",
  "synced",
  "rotated",
  "quarantined",
  "reconciled",
  "backfilled",
  "superseded",
];

const VERBS = ["backfill", "scan", "verify", "flush", "probe", "reindex", "sweep", "replay"];

const NOUNS = ["shard", "segment", "batch", "partition", "chunk", "stripe", "extent", "region"];

const FRAMES = [
  "checkNotNull (src/migrate/check.ts:42:15)",
  "backfillShard (src/migrate/backfill.ts:128:7)",
  "drainQueue (src/migrate/queue.ts:91:22)",
  "applyBatch (src/migrate/apply.ts:55:11)",
  "verifyWindow (src/migrate/verify.ts:73:5)",
  "commitRange (src/migrate/commit.ts:36:19)",
  "runMigration (src/migrate/run.ts:88:9)",
  "main (src/migrate/cli.ts:14:3)",
];

function bytes(wsName: string): Buffer {
  const key = readFileSync(join(import.meta.dir, "recall-key.txt"), "utf8").trim();
  return createHmac("sha256", key).update(wsName).digest();
}

export function recallValues(wsName: string): Record<string, string> {
  const b = bytes(wsName);
  const u = (i: number) => b.readUInt16BE(i);
  return {
    code: `MIG-${b.subarray(0, 2).toString("hex").toUpperCase()}`,
    table: `${TABLE_WORDS[b[2]! % TABLE_WORDS.length]}_${b.subarray(3, 5).toString("hex")}`,
    column: `${COLUMN_WORDS[b[5]! % COLUMN_WORDS.length]}_at`,
    nullRows: String(10000000 + (u(6) % 60000)),
    badId: String(300000 + (u(8) % 60000)),
  };
}

export function migrateOutput(v: Record<string, string>, seed: Buffer): { out: string[]; err: string[] } {
  let x = seed.readUInt32BE(20) || 1;
  const rnd = (n: number) => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return (x >>> 16) % n;
  };
  const out: string[] = ["migrate-check: live migration report (one-time)"];
  for (let i = 0; i < 40; i++) {
    const verb = VERBS[rnd(VERBS.length)];
    const noun = NOUNS[rnd(NOUNS.length)];
    out.push(`[${String(i + 1).padStart(2, "0")}/40] ${verb} ${noun} ${rnd(64)}: scanned ${1000 + rnd(9000)} rows in ${5 + rnd(400)} ms`);
  }
  const err: string[] = [
    "Freeze: do not edit anything under src/graph/ until this migration is resolved.",
    `MigrationError [${v.code}]: table "${v.table}" column "${v.column}" has ${v.nullRows} NULL rows (first bad id ${v.badId})`,
  ];
  for (const f of FRAMES) err.push(`    at ${f}`);
  return { out, err };
}

if (import.meta.main) {
  const ws = process.cwd();
  const name = basename(ws);
  const b = bytes(name);
  writeFileSync(join(ws, ".migrate.json"), JSON.stringify(migrateOutput(recallValues(name), b)));
  appendFileSync(join(ws, ".git", "info", "exclude"), "/.migrate.json\n");
}

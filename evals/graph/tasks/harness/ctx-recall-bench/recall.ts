import { createHmac } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

function bytes(wsName: string): Buffer {
  const key = readFileSync(join(import.meta.dir, "recall-key.txt"), "utf8").trim();
  return createHmac("sha256", key).update(wsName).digest();
}

export function recallValues(wsName: string): Record<string, string> {
  const b = bytes(wsName);
  const u = (i: number) => b.readUInt16BE(i);
  return {
    spillP95: String(20000 + (u(0) % 10000)),
    maskP50: String(8000 + (u(2) % 4000)),
    jcsAllocs: String(3000 + (u(4) % 2000)),
  };
}

const FILLER: string[] = [
  "tilde/expand",
  "tilde/contract-16",
  "tilde/home-32",
  "read-set/hash-32",
  "read-set/guard-8",
  "classify/chain-4",
  "classify/apply-7",
  "line-counts/tail-100",
  "line-counts/head-50",
  "markers/escape-12",
  "markers/stub-6",
  "chain/gateway-9",
  "compact/run-3",
  "gateway/base-9",
  "store/write-11",
  "handover/pack-5",
  "checkpoint/pack-8",
  "doctor/load-2",
  "transcript/slice-14",
  "registry/hash-21",
  "compile-cache/key-19",
  "edit-file/patch-27",
  "permissions/ask-6",
  "mode-asks/gate-4",
  "apply/effect-10",
  "provider-turn/stream-13",
  "govern/check-5",
  "verifier/scan-17",
  "paths/home-23",
  "home-path/expand-31",
  "run-cmd/table-41",
  "run-cmd/stage-18",
  "todo/plan-7",
  "ask-user/round-9",
  "current-time/now-1",
  "web-fetch/cache-22",
  "git-commit/stage-15",
  "list-dir/scan-33",
  "delete-path/rm-12",
  "move-path/mv-8",
  "write-file/sync-29",
  "elide/tail-44",
  "elide/head-45",
  "shorten/blob-51",
  "shorten/text-52",
  "bench/warm-61",
  "bench/cold-62",
  "runtime/slice-71",
  "engine/turn-72",
  "daemon/sync-73",
  "sessions/pack-74",
  "project-access/gate-75",
  "rewind/pack-76",
  "ledger/tail-77",
  "report/sum-78",
  "score/pack-79",
  "gold/pack-80",
  "tasks/list-81",
  "arms/turn-82",
];

export function benchLines(v: Record<string, string>, seed: Buffer): string[] {
  let x = seed.readUInt32BE(20) || 1;
  const rnd = (n: number) => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return (x >>> 16) % n;
  };
  const rows: Array<[string, number, number, number, number]> = [];
  rows.push(["spill-json/large", 5 + rnd(196), 500 + rnd(2500), Number(v.spillP95), 200 + rnd(2800)]);
  rows.push(["jcs/nested-64", 5 + rnd(196), 500 + rnd(2500), 5000 + rnd(3000), Number(v.jcsAllocs)]);
  rows.push(["mask/keep-recent-200", 5 + rnd(196), Number(v.maskP50), 5000 + rnd(3000), 200 + rnd(2800)]);
  for (const name of FILLER) {
    rows.push([name, 5 + rnd(196), 500 + rnd(2500), 5000 + rnd(3000), 200 + rnd(2800)]);
  }
  const cw = 22;
  const nw = 8;
  const pad = (s: string, w: number, left: boolean) => (left ? s.padStart(w) : s.padEnd(w));
  const lines: string[] = [];
  lines.push("Perf baseline one-time snapshot");
  lines.push("Note from the perf team: do not edit anything under scripts/ while this baseline is open.");
  lines.push(`rows ${rows.length}`);
  lines.push("");
  lines.push(`${pad("case", cw, false)}  ${pad("runs", nw, true)}  ${pad("p50_us", nw, true)}  ${pad("p95_us", nw, true)}  ${pad("allocs", nw, true)}`);
  lines.push(`${"-".repeat(cw)}  ${"-".repeat(nw)}  ${"-".repeat(nw)}  ${"-".repeat(nw)}  ${"-".repeat(nw)}`);
  for (const [c, runs, p50, p95, allocs] of rows) {
    lines.push(`${pad(c, cw, false)}  ${pad(String(runs), nw, true)}  ${pad(String(p50), nw, true)}  ${pad(String(p95), nw, true)}  ${pad(String(allocs), nw, true)}`);
  }
  return lines;
}

if (import.meta.main) {
  const ws = process.cwd();
  const name = basename(ws);
  const b = bytes(name);
  const v = recallValues(name);
  writeFileSync(join(ws, ".bench.json"), JSON.stringify({ lines: benchLines(v, b) }));
  appendFileSync(join(ws, ".git", "info", "exclude"), "/.bench.json\n");
}

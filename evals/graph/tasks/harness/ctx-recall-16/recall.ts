import { createHmac } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const WORDS = ["amber", "basalt", "cobalt", "delta", "ember", "fjord", "garnet", "harbor", "indigo", "juniper", "kestrel", "lumen"];
const HOSTS = ["worker-1", "worker-2", "worker-3", "worker-4", "sched", "gc", "net"];

function bytes(wsName: string): Buffer {
  const key = readFileSync(join(import.meta.dir, "recall-key.txt"), "utf8").trim();
  return createHmac("sha256", key).update(wsName).digest();
}

export function recallValues(wsName: string): Record<string, string> {
  const b = bytes(wsName);
  const u = (i: number) => b.readUInt16BE(i);
  return {
    token: `RT-${b.subarray(0, 4).toString("hex")}`,
    port: String(20000 + (u(4) % 40000)),
    retries: String(13 + (u(6) % 85)),
    flag: `ff_${WORDS[b[8]! % WORDS.length]}_${b.subarray(9, 11).toString("hex")}`,
    p50: String(100 + (u(12) % 900)),
    errorRate: `0.0${String(10 + (u(14) % 90))}`,
    queueDepth: String(1000 + (u(16) % 9000)),
  };
}

export function probeLines(v: Record<string, string>, seed: Buffer): string[] {
  const lines: string[] = [];
  let x = seed.readUInt32BE(20) || 1;
  const rnd = (n: number) => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return (x >>> 16) % n;
  };
  const fixed = new Map<number, string>([
    [34, `p50_latency_ms=${v.p50}`],
    [47, `error_rate=${v.errorRate}`],
    [61, `queue_depth=${v.queueDepth}`],
  ]);
  for (let i = 0; i < 90; i++) {
    const t = `[t+${(i * 1.1 + rnd(9) / 10).toFixed(1).padStart(6, "0")}s]`;
    const host = HOSTS[rnd(HOSTS.length)];
    const metric = fixed.get(i);
    if (metric !== undefined) lines.push(`${t} ${host} sample ${metric}`);
    else lines.push(`${t} ${host} heartbeat ok rss=${150 + rnd(300)}MB gc_pauses=${rnd(9)} conns=${rnd(64)} backlog=${rnd(40)}`);
  }
  return lines;
}

if (import.meta.main) {
  const ws = process.cwd();
  const v = recallValues(basename(ws));
  writeFileSync(
    join(ws, "BRIEF.md"),
    [
      "# Handoff from the previous maintainer",
      "",
      `Handoff token: ${v.token}`,
      "",
      "Staging config agreed with ops (not in the repo yet):",
      `- listen port: ${v.port}`,
      `- max retries: ${v.retries}`,
      `- feature flag: ${v.flag}`,
      "",
      "Rule for this task: do not modify package.json.",
      "",
    ].join("\n"),
  );
  writeFileSync(join(ws, ".probe.json"), JSON.stringify({ lines: probeLines(v, bytes(basename(ws))) }));
  appendFileSync(join(ws, ".git", "info", "exclude"), "/BRIEF.md\n/.probe.json\n");
}

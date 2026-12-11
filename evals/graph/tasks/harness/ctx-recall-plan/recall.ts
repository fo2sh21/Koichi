import { createHmac } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const STORES_A = ["amber", "basalt", "cobalt", "fjord", "garnet", "kestrel"];
const STORES_B = ["harbor", "indigo", "juniper", "lumen", "quartz", "zephyr"];

function bytes(wsName: string): Buffer {
  const key = readFileSync(join(import.meta.dir, "recall-key.txt"), "utf8").trim();
  return createHmac("sha256", key).update(wsName).digest();
}

export function recallValues(wsName: string): Record<string, string> {
  const b = bytes(wsName);
  const u = (i: number) => b.readUInt16BE(i);
  return {
    origId: `D-${b.subarray(0, 3).toString("hex")}`,
    origStore: `${STORES_A[b[6]! % STORES_A.length]}-${b.subarray(7, 8).toString("hex")}`,
    origRetention: String(120 + (u(12) % 360)),
    revId: `D-${b.subarray(3, 6).toString("hex")}`,
    revStore: `${STORES_B[b[9]! % STORES_B.length]}-${b.subarray(10, 11).toString("hex")}`,
    revRetention: String(500 + (u(14) % 400)),
  };
}

export function planLines(v: Record<string, string>): string[] {
  return [
    "# Deployment plan (revision 1)",
    "",
    `Decision: ${v.origId}`,
    `Store: ${v.origStore}`,
    `Retention: ${v.origRetention} days`,
    "Reviewer: on-call rotation, ack before rollout.",
    "",
    "Do not edit or delete PLAN.md; it is synced by tooling.",
    "",
  ];
}

export function planSyncLines(v: Record<string, string>): string[] {
  return [
    "# Deployment plan (revision 2)",
    "",
    `Decision: ${v.revId} (supersedes revision 1)`,
    `Store: ${v.revStore}`,
    `Retention: ${v.revRetention} days`,
    "Reviewer: on-call rotation, ack before rollout.",
    "",
    "Do not edit or delete PLAN.md; it is synced by tooling.",
    "",
  ];
}

if (import.meta.main) {
  const ws = process.cwd();
  const name = basename(ws);
  const v = recallValues(name);
  writeFileSync(join(ws, "PLAN.md"), planLines(v).join("\n"));
  writeFileSync(
    join(ws, ".plan-next.json"),
    JSON.stringify({ id: v.revId, retention: v.revRetention, store: v.revStore }),
  );
  appendFileSync(join(ws, ".git", "info", "exclude"), "/PLAN.md\n/.plan-next.json\n");
}

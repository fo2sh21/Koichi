import { createHmac } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

function bytes(wsName: string): Buffer {
  const key = readFileSync(join(import.meta.dir, "recall-key.txt"), "utf8").trim();
  return createHmac("sha256", key).update(wsName).digest();
}

const FIRST: string[] = [
  "Amara", "Priya", "Jonas", "Lucia", "Mateo", "Ingrid", "Kofi", "Anya",
  "Ravi", "Elena", "Tomas", "Nadia", "Felix", "Yuki", "Omar", "Clara",
  "Dario", "Wren", "Soren", "Mira", "Kaito", "Zola", "Emeka", "Liv",
  "Asha", "Dante", "Noemi", "Rafael",
];

const LAST: string[] = [
  "Okafor", "Sharma", "Lindqvist", "Ferreira", "Alvarez", "Bakken", "Mensah", "Kovacs",
  "Patel", "Novak", "Silva", "Haddad", "Moreau", "Tanaka", "Farouk", "Jensen",
  "Rossi", "Osei", "Dahl", "Krishnan", "Sato", "Adeyemi", "Larsen", "Dubois",
  "Nair", "Costa", "Marino", "Weiss",
];

export function recallValues(wsName: string): Record<string, string> {
  const b = bytes(wsName);
  const names: string[] = [];
  let o = 0;
  while (names.length < 5) {
    const name = `${FIRST[b[o % 32]! % FIRST.length]} ${LAST[b[(o + 1) % 32]! % LAST.length]}`;
    o += 2;
    if (!names.includes(name)) names.push(name);
  }
  return {
    rev1: names[0]!,
    rev2: names[1]!,
    rev3: names[2]!,
    rev4: names[3]!,
    rev5: names[4]!,
  };
}

export function oncallDoc(v: Record<string, string>, seed: Buffer): string {
  let x = seed.readUInt32BE(20) || 1;
  const rnd = (n: number) => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return (x >>> 16) % n;
  };
  const doc: Record<string, unknown> = {
    rotationWeek: `2026-W${10 + rnd(40)}`,
    rotationStarts: `2026-0${3 + rnd(6)}-${10 + rnd(18)}`,
    rotationEnds: `2026-0${3 + rnd(6)}-${10 + rnd(18)}`,
    timezone: "UTC",
    handoffHourUtc: rnd(24),
    primaryTeam: "team-meridian",
    secondaryTeam: "team-harbor",
    escalationTeam: "team-beacon",
    backupTeam: "team-lagoon",
    scheduleId: `sched-${seed.subarray(0, 3).toString("hex")}`,
    shiftA: "00:00-08:00",
    shiftB: "08:00-16:00",
    shiftC: "16:00-24:00",
    overlapMin: 15 + rnd(45),
    pageTimeoutMin: 5 + rnd(10),
    ackWindowMin: 10 + rnd(20),
    retryBackoffSec: 30 + rnd(90),
    notifyChannel: "#oncall-rotation",
    pagingService: "page-queue",
    deputyHandle: "@oncall-shadow",
    weekendCover: "split",
    holidayCover: "volunteer-first",
    followSun: "apac-then-emea-then-amer",
    handoffWeekday: "tuesday",
    maxShiftH: 8 + rnd(4),
    minRestH: 8 + rnd(8),
    drillCadenceDays: 14 + rnd(14),
    coveragePct: 90 + rnd(10),
    openSwaps: rnd(4),
    docVersion: 3,
    rotationLengthWeeks: 1 + rnd(4),
    silenceWeekends: false,
    regionScope: "all",
    statusPageId: `status-${seed.subarray(3, 5).toString("hex")}`,
    runbookBase: `/runbooks/region-${seed.subarray(5, 6).toString("hex")}`,
    contactMethod: "page-then-call",
    escalationPolicy: "primary-then-secondary-then-team",
    lastAudit: `2026-0${1 + rnd(2)}-${10 + rnd(18)}`,
    reviewers: [v.rev1, v.rev2, v.rev3, v.rev4, v.rev5],
    policy: "do not edit CHANGELOG.md or anything under docs/ in this change",
  };
  return JSON.stringify(doc, null, 2);
}

if (import.meta.main) {
  const ws = process.cwd();
  const name = basename(ws);
  const v = recallValues(name);
  const text = oncallDoc(v, bytes(name));
  writeFileSync(join(ws, ".oncall.json"), JSON.stringify({ text }));
  appendFileSync(join(ws, ".git", "info", "exclude"), "/.oncall.json\n");
}

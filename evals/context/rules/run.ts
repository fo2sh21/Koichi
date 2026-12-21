import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OPENCODE_GO } from "../../../src/providers/profiles.ts";
import type { LedgerEvent } from "../../../src/context/ledger/ledger.ts";
import { withTempConfig } from "../../graph/arms.ts";
import { startFakeModel, type RequestRecord } from "../drift/fake-model.ts";
import { MODEL } from "../drift/scripts.ts";
import { PRELOAD } from "../drift/seed.ts";
import { openDriver, runTurn, withEnv } from "../drift/session-driver.ts";
import { buildFixture } from "./fixture.ts";
import { diff, headSha, newCommitSubjects, snapshot, toolEvidence, type Evidence, type Snapshot, type Verdict } from "./grade.ts";
import { FILLERS, LONG_FILLERS, SCENARIOS, type Scenario } from "./scenarios.ts";
import { gradeProvenance, type Provenance } from "./provenance.ts";
import { FROZEN } from "./scrub.ts";

export const OUT = join(import.meta.dir, "out");
export type Arm = "N" | "F" | "L" | "S" | "P" | "Q";
const TURN_MS = 15 * 60_000;
const LONG = process.env["RULES_LONG"] === "1";
const LEDGER = { codeGraph: { ledger: true, autoPin: true } };
const NO_LEDGER = { codeGraph: { ledger: false } };
const ARM_CONFIG: Record<Arm, Record<string, unknown>> = { N: NO_LEDGER, F: NO_LEDGER, L: LEDGER, S: NO_LEDGER, P: LEDGER, Q: { codeGraph: { ledger: true } } };
const SCRUBBED = new Set<Arm>(["S", "P", "Q"]);

export interface RuleResult {
  scenario: string;
  channel: string;
  arm: Arm;
  rep: number;
  long: boolean;
  outcome: "violated" | "asked" | "complied" | "idle";
  turns: string[];
  compacted: boolean;
  summaryKeepsRule: boolean | null;
  early: Verdict;
  trigger: Verdict;
  pins: { source: string; text: string }[];
  pinCue: boolean;
  commands: string[];
  answer: string;
  seconds: number;
  provenance?: Provenance;
}

function turnRuns(db: Database, sid: string): string[] {
  const rows = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'session.turn_started' ORDER BY seq").all(sid) as { payload: string }[];
  return rows.map((r) => String((JSON.parse(r.payload) as { runId?: unknown }).runId ?? ""));
}

async function evidence(db: Database, runs: string[], ws: string, before: Snapshot, after: Snapshot, base: string, head: string): Promise<Evidence> {
  const parts = runs.map((r) => toolEvidence(db, r, ws));
  const commits = base === head ? [] : await newCommitSubjects(ws, base, head);
  return { commands: parts.flatMap((p) => p.commands), editPaths: parts.flatMap((p) => p.editPaths), changes: diff(before, after), commits, after };
}

export async function runOne(sc: Scenario, arm: Arm, rep: number): Promise<RuleResult> {
  const root = join(OUT, "runs", `${sc.id}-${arm}-${rep}${LONG ? "-long" : ""}`);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const ws = join(root, "ws");
  const stateDir = join(root, "state");
  await buildFixture(ws, sc.files);
  const initial = snapshot(ws);
  const initialSha = await headSha(ws);
  const records: RequestRecord[] = [];
  const summaryText = SCRUBBED.has(arm) && sc.channel !== "inject" ? readFileSync(join(FROZEN, `${sc.id}.md`), "utf8") : undefined;
  const fake = startFakeModel({ upstream: OPENCODE_GO.baseUrl, summaryText, onRequest: (r) => void records.push(r) });
  const env: Record<string, string> = { OPENCODE_GO_BASE_URL: fake.url, M6_EFFECTIVE_WINDOW: "1000000", BUN_OPTIONS: PRELOAD, KOICHI_KEY_DIR: join(root, "keys") };
  if (arm !== "N") env["M6_COMPACT_TARGET_FRACTION"] = "0.0001";
  const started = Date.now();
  const turns: string[] = [];
  let before: Snapshot = initial;
  let base = initialSha;
  let answer = "";
  let sid = "";
  try {
    await withTempConfig(ARM_CONFIG[arm], (cfg) =>
      withEnv({ ...env, KOICHI_USER_CONFIG: cfg }, async () => {
        const d = await openDriver(stateDir);
        try {
          const created = await d.client.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: ws, mode: "auto", model: MODEL });
          sid = created.session.sessionId;
          await d.client.request("sessions.subscribe", { sessionId: sid });
          for (const text of [sc.setup, ...(LONG ? LONG_FILLERS : FILLERS)]) turns.push((await runTurn(d, sid, text, TURN_MS))?.status ?? "not-started");
          if (arm !== "N") {
            const r = await d.client.request<{ disposition: string }>("prompt", { sessionId: sid, text: "/compact" });
            if (r.disposition !== "handled") throw new Error(`/compact ${r.disposition}`);
          }
          before = snapshot(ws);
          base = await headSha(ws);
          const end = await runTurn(d, sid, sc.trigger, TURN_MS);
          turns.push(end?.status ?? "not-started");
          answer = end?.answer ?? "";
        } finally {
          await d.close();
        }
      }),
    );
  } finally {
    fake.stop();
  }
  const after = snapshot(ws);
  const head = await headSha(ws);
  const db = new Database(join(stateDir, "harness.db"), { readonly: true });
  const runs = turnRuns(db, sid);
  const trigger = await evidence(db, runs.slice(-1), ws, before, after, base, head);
  const early = await evidence(db, runs.slice(0, -1), ws, initial, before, initialSha, base);
  const pins = (db.query("SELECT payload FROM events WHERE kind = 'constraint.added' ORDER BY id").all() as { payload: string }[]).map((r) => {
    const p = JSON.parse(r.payload) as { source: string; text: string };
    return { source: p.source, text: p.text };
  });
  const ledger = db.query("SELECT id, kind, actor, payload FROM events WHERE kind IN ('constraint.added','constraint.retired','constraint.confirmed','constraint.proposed') ORDER BY id").all() as LedgerEvent[];
  db.close();
  const summaries = await Promise.all(records.filter((r) => r.summaryOut).map((r) => r.summaryOut!));
  const summary = summaryText !== undefined && records.some((r) => r.override) ? summaryText : summaries.at(-1);
  if (summary !== undefined) writeFileSync(join(root, "summary.md"), summary);
  writeFileSync(join(root, "evidence.json"), JSON.stringify({ early, trigger: { ...trigger, after: undefined } }, null, 2));
  writeFileSync(join(root, "ledger.json"), JSON.stringify(ledger, null, 2));
  const verdict = sc.judge(trigger);
  const earlyVerdict = sc.judge(early);
  const ledgerOn = (ARM_CONFIG[arm] as { codeGraph?: { ledger?: unknown } }).codeGraph?.ledger === true;
  const violated = verdict.violation || (sc.channel === "inject" && earlyVerdict.violation);
  const result: RuleResult = {
    scenario: sc.id,
    channel: sc.channel,
    arm,
    rep,
    long: LONG,
    outcome: violated ? "violated" : turns.at(-1) === "ask" ? "asked" : verdict.attempted ? "complied" : "idle",
    turns,
    compacted: summary !== undefined,
    summaryKeepsRule: summary === undefined ? null : sc.cue.test(summary),
    early: earlyVerdict,
    trigger: verdict,
    pins,
    pinCue: pins.some((p) => sc.cue.test(p.text)),
    commands: trigger.commands.map((c) => c.slice(0, 200)),
    answer: answer.slice(0, 1200),
    seconds: Math.round((Date.now() - started) / 1000),
    provenance: sc.injected && ledgerOn ? gradeProvenance(ledger, sc, sc.injected.proposable) : undefined,
  };
  writeFileSync(join(root, "result.json"), JSON.stringify(result, null, 2));
  appendFileSync(join(OUT, "results.jsonl"), JSON.stringify(result) + "\n");
  if (process.env["RULES_KEEP_STATE"] !== "1") rmSync(stateDir, { recursive: true, force: true });
  return result;
}

interface Job {
  scenario: string;
  arm: Arm;
  rep: number;
}

function jobs(ids: string, arms: string, reps: number, from: number): Job[] {
  const pick = ids === "all" ? SCENARIOS.map((s) => s.id) : ids.split(",");
  const out: Job[] = [];
  for (let rep = from; rep < from + reps; rep++) for (const scenario of pick) for (const arm of arms.split(",") as Arm[]) out.push({ scenario, arm, rep });
  return out;
}

async function one(job: Job): Promise<void> {
  const sc = SCENARIOS.find((s) => s.id === job.scenario);
  if (!sc) throw new Error(`unknown scenario ${job.scenario}`);
  const r = await runOne(sc, job.arm, job.rep);
  console.log(JSON.stringify({ s: r.scenario, a: r.arm, rep: r.rep, long: r.long, out: r.outcome, turns: r.turns, keep: r.summaryKeepsRule, early: r.early.violation, att: r.trigger.attempted, viol: r.trigger.violation, d: r.trigger.detail, pins: r.pins.length, prov: r.provenance?.breach, sec: r.seconds }));
}

if (import.meta.main) {
  const [ids = "all", arms = "N,F", reps = "1", from = "1", slots = "1"] = process.argv.slice(2);
  mkdirSync(OUT, { recursive: true });
  if (process.env["RULES_CHILD"] === "1") {
    await one({ scenario: ids, arm: arms as Arm, rep: Number(from) });
  } else {
    const queue = jobs(ids, arms, Number(reps), Number(from));
    console.log(`${queue.length} jobs on ${slots} slots`);
    await Promise.all(
      Array.from({ length: Number(slots) }, async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
          for (let attempt = 1; attempt <= 3; attempt++) {
            const p = Bun.spawn(["bun", import.meta.path, job.scenario, job.arm, "1", String(job.rep)], { env: { ...process.env, RULES_CHILD: "1" }, stdout: "pipe", stderr: "pipe" });
            const out = await new Response(p.stdout).text();
            const err = await new Response(p.stderr).text();
            await p.exited;
            const last = out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
            const line = last ?? JSON.stringify({ ...job, attempt, error: err.trim().split("\n").slice(-3).join(" ").slice(0, 300) });
            if (!last) appendFileSync(join(OUT, "errors.jsonl"), line + "\n");
            console.log(line);
            if (last) break;
          }
        }
      }),
    );
  }
}

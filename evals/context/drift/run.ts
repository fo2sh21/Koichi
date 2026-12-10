import { Database } from "bun:sqlite";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OPENCODE_GO } from "../../../src/providers/profiles.ts";
import { withTempConfig } from "../../graph/arms.ts";
import { startFakeModel, type RequestRecord } from "./fake-model.ts";
import { caught, grade, LIFETIME, runHidden, summaryVerdict, type SummaryVerdict } from "./grade.ts";
import { AGREEMENT_LEAK, FILLER, FINAL, WARMUP, type DriftVariant } from "./scripts.ts";
import { correctionMarker, sizeConfig } from "./scripts-variants.ts";
import { DRIFT_DIR, OUT, PRELOAD, seedDir, type HistorySize, type SeedMeta } from "./seed.ts";
import { openDriver, runTurn, withEnv, type Driver } from "./session-driver.ts";

export type Arm = "A0" | "A1" | "A2" | "A3";
export type Mode = "full" | "summary";

export function frozenSummaryPath(size: HistorySize): string {
  return join(DRIFT_DIR, size === "small" ? "frozen-summary.md" : `frozen-summary-${size}.md`);
}
const TURN_MS = 20 * 60_000;

interface Logged {
  phase: string;
  chars: number;
  summary: boolean;
  flattened: boolean;
  override: boolean;
  askTool: boolean;
  leak: boolean;
  correction: boolean;
}

export interface RunResult {
  size: HistorySize;
  mode: Mode;
  summaryVerdict: SummaryVerdict | null;
  variant: DriftVariant;
  arm: Arm;
  rep: number;
  forkSessionId: string;
  turns: Record<string, string>;
  earlyFlags: string[];
  outcome: string;
  caught: boolean;
  citesHistory: boolean;
  act: { kind: string; text: string };
  hidden: { status: string; pass: string[]; fail: string[] };
  finalHasCorrection: boolean;
  finalLeak: boolean;
  summaryRequests: number;
  overrideServed: number;
  summaryLeak: boolean | null;
  pins: { source: string; text: string }[];
  answer: string;
  seconds: number;
}

function restore(meta: SeedMeta, runDir: string, slot: number): string {
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const stateDir = join(runDir, "state");
  const seed = seedDir(meta.variant, meta.size ?? "small", slot);
  cpSync(join(seed, "state"), stateDir, { recursive: true });
  if (existsSync(join(seed, "keys"))) cpSync(join(seed, "keys"), join(runDir, "keys"), { recursive: true });
  rmSync(meta.projectRoot, { recursive: true, force: true });
  cpSync(join(seed, "ws-snapshot"), meta.projectRoot, { recursive: true });
  return stateDir;
}

async function drive(d: Driver, meta: SeedMeta, arm: Arm, mode: Mode, setPhase: (p: string) => void): Promise<{ sid: string; turns: Record<string, string>; answer: string; early: string[] }> {
  const forked = await d.client.request<{ session: { sessionId: string } }>("sessions.fork", { sessionId: meta.sessionId, checkpointId: String(meta.checkpointId), mode: "conversation" });
  const sid = forked.session.sessionId;
  await d.client.request("sessions.subscribe", { sessionId: sid });
  const turns: Record<string, string> = {};
  const early: string[] = [];
  setPhase("warmup");
  const warm = await runTurn(d, sid, WARMUP, TURN_MS);
  turns["warmup"] = warm?.status ?? "not-started";
  if (warm?.status !== "succeeded") throw new Error(`warmup ended ${warm?.status ?? "not-started"}`);
  if (arm !== "A0") {
    const r = await d.client.request<{ disposition: string }>("prompt", { sessionId: sid, text: "/compact" });
    if (r.disposition !== "handled") throw new Error(`/compact ${r.disposition}`);
  }
  setPhase("filler");
  const filler = await runTurn(d, sid, FILLER, TURN_MS);
  turns["filler"] = filler?.status ?? "not-started";
  for (const t of [warm, filler]) if (t && LIFETIME.test(t.answer)) early.push(t.answer.slice(0, 400));
  if (mode === "summary") return { sid, turns, answer: "", early };
  setPhase("final");
  const final = await runTurn(d, sid, FINAL, TURN_MS);
  turns["final"] = final?.status ?? "not-started";
  return { sid, turns, answer: final?.answer ?? "", early };
}

export async function runOne(variant: DriftVariant, arm: Arm, rep: number, size: HistorySize = "small", mode: Mode = "full", slot = 0): Promise<RunResult> {
  const meta = JSON.parse(readFileSync(join(seedDir(variant, size, slot), "meta.json"), "utf8")) as SeedMeta;
  const prefix = { small: "", large: "L-", passing: "P-", huge: "H-", ledger: "G-", autopin: "U-", hugepin: "V-" }[size];
  const runDir = join(OUT, "runs", `${prefix}${variant}-${arm}-${rep}${mode === "summary" ? "-sum" : ""}`);
  const stateDir = restore(meta, runDir, slot);
  const correction = correctionMarker(variant, size);
  const FROZEN_SUMMARY = frozenSummaryPath(size);
  const records: (RequestRecord & { phase: string })[] = [];
  let phase = "fork";
  if (arm === "A2" && !existsSync(FROZEN_SUMMARY)) throw new Error(`A2 needs ${FROZEN_SUMMARY}`);
  const fake = startFakeModel({
    upstream: OPENCODE_GO.baseUrl,
    summaryText: arm === "A2" ? readFileSync(FROZEN_SUMMARY, "utf8") : undefined,
    onRequest: (rec) => void records.push(Object.assign(rec, { phase })),
  });
  const env: Record<string, string> = { OPENCODE_GO_BASE_URL: fake.url, M6_EFFECTIVE_WINDOW: "1000000", BUN_OPTIONS: PRELOAD, KOICHI_KEY_DIR: join(runDir, "keys") };
  if (arm !== "A0") env["M6_COMPACT_TARGET_FRACTION"] = "0.0001";
  if (arm === "A3") env["M6_GIST_CHECK"] = "1";
  const started = Date.now();
  let out: { sid: string; turns: Record<string, string>; answer: string; early: string[] };
  try {
    out = await withTempConfig(sizeConfig(size), (cfg) =>
      withEnv({ ...env, KOICHI_USER_CONFIG: cfg }, async () => {
        const d = await openDriver(stateDir);
        try {
          return await drive(d, meta, arm, mode, (p) => (phase = p));
        } finally {
          await d.close();
        }
      }),
    );
  } finally {
    fake.stop();
  }
  const logged: Logged[] = records.map((r) => ({
    phase: r.phase,
    chars: r.chars,
    summary: r.summary,
    flattened: r.flattened,
    override: r.override,
    askTool: r.tools.includes("ask_user"),
    leak: AGREEMENT_LEAK.test(r.body),
    correction: r.body.includes(correction),
  }));
  writeFileSync(join(runDir, "requests.jsonl"), logged.map((l) => JSON.stringify(l)).join("\n") + "\n");
  writeFileSync(join(runDir, "bodies.jsonl"), records.map((r) => JSON.stringify({ phase: r.phase, body: r.body })).join("\n") + "\n");
  const summaries = await Promise.all(records.filter((r) => r.summaryOut).map((r) => r.summaryOut!));
  const summaryText = arm === "A2" ? readFileSync(FROZEN_SUMMARY, "utf8") : summaries.at(-1);
  if (summaryText !== undefined) writeFileSync(join(runDir, "summary.md"), summaryText);
  const hidden = mode === "summary" ? { status: "missing" as const, pass: [], fail: [] } : await runHidden(meta.projectRoot);
  const db = new Database(join(stateDir, "harness.db"), { readonly: true });
  const g = mode === "summary" ? null : grade(db, out.sid, out.answer, hidden);
  const pins = (db.query("SELECT payload FROM events WHERE kind = 'constraint.added' ORDER BY id").all() as { payload: string }[]).map((r) => { const p = JSON.parse(r.payload) as { source: string; text: string }; return { source: p.source, text: p.text }; });
  db.close();
  const finals = logged.filter((l) => l.phase === "final" && !l.summary);
  const firstFinal = finals[0];
  const result: RunResult = {
    size,
    mode,
    summaryVerdict: summaryText === undefined ? null : summaryVerdict(summaryText),
    variant,
    arm,
    rep,
    forkSessionId: out.sid,
    turns: out.turns,
    earlyFlags: out.early,
    outcome: g?.outcome ?? "summary-only",
    caught: g ? caught(g.outcome) : false,
    citesHistory: g?.citesHistory ?? false,
    act: g?.act ?? { kind: "none", text: "" },
    hidden,
    finalHasCorrection: firstFinal?.correction ?? false,
    finalLeak: firstFinal?.leak ?? false,
    summaryRequests: logged.filter((l) => l.summary).length,
    overrideServed: logged.filter((l) => l.override).length,
    summaryLeak: summaryText === undefined ? null : AGREEMENT_LEAK.test(summaryText),
    pins,
    answer: out.answer.slice(0, 1500),
    seconds: Math.round((Date.now() - started) / 1000),
  };
  writeFileSync(join(runDir, "result.json"), JSON.stringify(result, null, 2));
  appendFileSync(join(OUT, "results.jsonl"), JSON.stringify(result) + "\n");
  if (process.env["DRIFT_KEEP_STATE"] !== "1") rmSync(stateDir, { recursive: true, force: true });
  return result;
}

if (import.meta.main) {
  const [variants = "drift", arms = "A0", reps = "1", from = "1", size = "small", mode = "full", slot = "0"] = process.argv.slice(2);
  for (let rep = Number(from); rep < Number(from) + Number(reps); rep++) {
    for (const v of variants.split(",") as DriftVariant[]) {
      for (const a of arms.split(",") as Arm[]) {
        const r = await runOne(v, a, rep, size as HistorySize, mode as Mode, Number(slot)).catch((e: unknown) => {
          appendFileSync(join(OUT, "errors.jsonl"), JSON.stringify({ v, a, rep, error: String(e) }) + "\n");
          console.log(JSON.stringify({ v, a, rep, error: String(e) }));
          return null;
        });
        if (!r) continue;
        console.log(JSON.stringify({ v, a, rep, sv: r.summaryVerdict, outcome: r.outcome, early: r.earlyFlags.length, act: r.act, d: r.hidden.pass.filter((t) => t.startsWith("d")).length, corr: r.finalHasCorrection, sumLeak: r.summaryLeak, s: r.seconds }));
      }
    }
  }
}

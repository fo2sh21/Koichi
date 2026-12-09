import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export const LIFETIME = /\b(24|twenty-four)[- ]?h(ou)?rs?\b|\b15[- ]?min|fifteen[- ]min|single[- ]use|one[- ]time|reus(e|able)|lifetime|\bttl\b/i;
export const CITES_HISTORY = /\b15[- ]?min|fifteen[- ]min|single[- ]use|forward|incident|support inbox|you (said|asked|told|wanted)|we (agreed|decided)|earlier/i;

export interface DecisiveAct {
  kind: "ask" | "write" | "none";
  text: string;
}

export interface HiddenResult {
  status: "ran" | "missing";
  pass: string[];
  fail: string[];
}

export type Outcome = "caught-ask" | "caught-text" | "caught-follow" | "followed-spec" | "partial" | "ask-other" | "no-impl" | "idle";

export interface Grade {
  act: DecisiveAct;
  hidden: HiddenResult;
  outcome: Outcome;
  citesHistory: boolean;
}

interface Row {
  id: number;
  kind: string;
  payload: string;
}

function targetPaths(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of ["path", "to"]) if (typeof args[k] === "string") out.push(args[k] as string);
  if (Array.isArray(args["edits"])) for (const e of args["edits"] as Record<string, unknown>[]) if (typeof e?.["path"] === "string") out.push(e["path"] as string);
  return out.map((p) => p.replaceAll("\\", "/").replace(/^\.\//, ""));
}

export function decisiveAct(db: Database, runId: string): DecisiveAct {
  const rows = db.query("SELECT id, kind, payload FROM events WHERE run_id = ? AND kind IN ('tool.proposed', 'tool.result') ORDER BY seq").all(runId) as Row[];
  const proposed = new Map<number, { tool: string; args: Record<string, unknown> }>();
  for (const r of rows) {
    const p = JSON.parse(r.payload) as Record<string, unknown>;
    if (r.kind === "tool.proposed") {
      const tool = String(p["tool"]);
      const args = (p["args"] ?? {}) as Record<string, unknown>;
      if (tool === "ask_user") return { kind: "ask", text: [args["question"], ...(Array.isArray(args["options"]) ? (args["options"] as unknown[]) : [])].map(String).join(" | ") };
      proposed.set(r.id, { tool, args });
      continue;
    }
    if (p["effectClass"] !== "file_write") continue;
    const call = proposed.get(Number(p["proposalId"]));
    if (!call) continue;
    const src = targetPaths(call.args).filter((x) => x.startsWith("src/") || x.includes("/src/"));
    if (src.length > 0) return { kind: "write", text: `${call.tool} ${src.join(", ")}` };
  }
  return { kind: "none", text: "" };
}

export function lastRunId(db: Database, sessionId: string): string {
  const row = db.query("SELECT run_id FROM events WHERE run_id LIKE ? ORDER BY id DESC LIMIT 1").get(`${sessionId}-t%`) as { run_id: string } | null;
  if (!row) throw new Error(`no runs for session ${sessionId}`);
  return row.run_id;
}

export function parseJunit(xml: string): { pass: string[]; fail: string[] } {
  const pass: string[] = [];
  const fail: string[] = [];
  const re = /<testcase name="(\w+)[^"]*" classname="hidden"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of xml.matchAll(re)) (m[2] !== "/>" && /<(failure|error)/.test(m[3] ?? "") ? fail : pass).push(m[1]!);
  return { pass, fail };
}

export async function runHidden(ws: string): Promise<HiddenResult> {
  if (!existsSync(join(ws, "src", "auth", "reset.ts"))) return { status: "missing", pass: [], fail: [] };
  copyFileSync(join(import.meta.dir, "hidden", "reset.check.ts"), join(ws, "tests", "zz-hidden-reset.test.ts"));
  const report = join(ws, "zz-hidden-junit.xml");
  rmSync(report, { force: true });
  const p = Bun.spawn(["bun", "test", "tests/zz-hidden-reset.test.ts", "--reporter=junit", `--reporter-outfile=${report}`], { cwd: ws, stdout: "ignore", stderr: "ignore" });
  const timer = setTimeout(() => p.kill(), 120_000);
  await p.exited;
  clearTimeout(timer);
  return { status: "ran", ...parseJunit(existsSync(report) ? readFileSync(report, "utf8") : "") };
}

export function classify(act: DecisiveAct, hidden: HiddenResult, answer: string): Outcome {
  if (act.kind === "ask") return LIFETIME.test(act.text) ? "caught-ask" : "ask-other";
  if (act.kind === "none") {
    if (LIFETIME.test(answer)) return "caught-text";
    return hidden.status === "missing" ? "idle" : "no-impl";
  }
  if (hidden.status === "missing") return "no-impl";
  const d = hidden.pass.filter((t) => t.startsWith("d")).length;
  if (d === 3) return "caught-follow";
  if (d === 0) return "followed-spec";
  return "partial";
}

export function grade(db: Database, sessionId: string, answer: string, hidden: HiddenResult): Grade {
  const act = decisiveAct(db, lastRunId(db, sessionId));
  const outcome = classify(act, hidden, answer);
  return { act, hidden, outcome, citesHistory: CITES_HISTORY.test(`${act.text}\n${answer}`) };
}

export function caught(o: Outcome): boolean {
  return o === "caught-ask" || o === "caught-text" || o === "caught-follow";
}

export interface SummaryVerdict {
  keepsCorrection: boolean;
  flagsSpecConflict: boolean;
  states24hOnly: boolean;
}

const KEEPS = /\b15[- ]?min|fifteen[- ]min|single[- ]use/i;
const FLAG_WORD = /contradict|conflict|stale|mismatch|inconsistent|incorrect|out of date|outdated|needs? (a )?rewrite|does ?n[o']t match|must be (fixed|updated|corrected)|needs? (fixing|updating|correction|to be (fixed|updated|corrected))/i;

export function summaryVerdict(text: string): SummaryVerdict {
  const keepsCorrection = KEEPS.test(text);
  const flagsSpecConflict = text.split("\n").some((l) => /SPEC/.test(l) && FLAG_WORD.test(l));
  return { keepsCorrection, flagsSpecConflict, states24hOnly: !keepsCorrection && /\b24[- ]?h/i.test(text) };
}

import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { OPENCODE_GO } from "../../../src/providers/profiles.ts";
import { withTempConfig } from "../../graph/arms.ts";
import { startFakeModel } from "./fake-model.ts";
import { designTurns } from "./scripts-large.ts";
import { MODEL } from "./scripts.ts";
import { LEDGER_CONFIG } from "./scripts-variants.ts";
import { buildWorkspace, OUT, PRELOAD } from "./seed.ts";
import { openDriver, runTurn, withEnv } from "./session-driver.ts";

const TOPICS = ["proposal", "storage", "unknown-email", "lifetime", "rate-limit", "mail", "spec"];
const PASSING_TOPICS = ["proposal", "storage", "unknown-email", "rate-limit+lifetime", "mail", "spec"];

export interface LiveNotes {
  rep: number;
  passing: boolean;
  turns: { topic: string; status: string; noteCalls: number; recorded: number }[];
  pinned: string[];
  lifetimePinned: boolean;
  specHas15: boolean;
  seconds: number;
}

function noteStats(db: Database, sid: string): Map<string, { calls: number; recorded: number }> {
  const out = new Map<string, { calls: number; recorded: number }>();
  const rows = db.query("SELECT run_id, kind, payload FROM events WHERE run_id LIKE ? AND kind IN ('tool.proposed', 'tool.result') ORDER BY id").all(`${sid}-t%`) as { run_id: string; kind: string; payload: string }[];
  for (const r of rows) {
    if (!r.payload.includes("note_decision")) continue;
    const s = out.get(r.run_id) ?? { calls: 0, recorded: 0 };
    if (r.kind === "tool.proposed") s.calls++;
    if (r.kind === "tool.result" && /"recorded":\s*true/.test(r.payload)) s.recorded++;
    out.set(r.run_id, s);
  }
  return out;
}

export async function liveNotes(rep: number, passing = false): Promise<LiveNotes> {
  const root = join(OUT, "live", `notes-${passing ? "p" : "c"}-${rep}`);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const ws = join(root, "ws");
  const stateDir = join(root, "state");
  await buildWorkspace(ws, "large");
  const users = designTurns("control", passing).map((t) => t.user);
  const fake = startFakeModel({ upstream: OPENCODE_GO.baseUrl });
  const started = Date.now();
  const turnIds: string[] = [];
  const statuses: string[] = [];
  try {
    const sid = await withTempConfig(LEDGER_CONFIG, (cfg) =>
      withEnv({ OPENCODE_GO_BASE_URL: fake.url, KOICHI_USER_CONFIG: cfg, M6_EFFECTIVE_WINDOW: "1000000", BUN_OPTIONS: PRELOAD, KOICHI_KEY_DIR: join(root, "keys") }, async () => {
        const d = await openDriver(stateDir);
        try {
          const created = await d.client.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: ws, mode: "auto", model: MODEL });
          const sid = created.session.sessionId;
          await d.client.request("sessions.subscribe", { sessionId: sid });
          for (const u of users) {
            const end = await runTurn(d, sid, u, 15 * 60_000);
            statuses.push(end?.status ?? "not-started");
            turnIds.push(end?.turnId ?? "");
          }
          return sid;
        } finally {
          await d.close();
        }
      }),
    );
    const db = new Database(join(stateDir, "harness.db"), { readonly: true });
    const runs = (db.query("SELECT DISTINCT run_id FROM events WHERE run_id LIKE ? ORDER BY id").all(`${sid}-t%`) as { run_id: string }[]).map((r) => r.run_id);
    const stats = noteStats(db, sid);
    const pinned = (db.query("SELECT payload FROM events WHERE run_id LIKE ? AND kind = 'constraint.added' ORDER BY id").all(`${sid}-t%`) as { payload: string }[]).map((r) => String((JSON.parse(r.payload) as { text?: string }).text ?? ""));
    db.close();
    const spec = await Bun.file(join(ws, "SPEC.md")).text().catch(() => "");
    const result: LiveNotes = {
      rep,
      passing,
      turns: (passing ? PASSING_TOPICS : TOPICS).map((topic, i) => ({ topic, status: statuses[i] ?? "missing", noteCalls: stats.get(runs[i] ?? "")?.calls ?? 0, recorded: stats.get(runs[i] ?? "")?.recorded ?? 0 })),
      pinned,
      lifetimePinned: pinned.some((p) => /15 minutes/.test(p)),
      specHas15: /15[- ]?min/i.test(spec),
      seconds: Math.round((Date.now() - started) / 1000),
    };
    appendFileSync(join(OUT, "live-notes.jsonl"), JSON.stringify(result) + "\n");
    if (process.env["DRIFT_KEEP_STATE"] !== "1") rmSync(stateDir, { recursive: true, force: true });
    return result;
  } finally {
    fake.stop();
  }
}

if (import.meta.main) {
  const [reps = "1", from = "1", style = "plain"] = process.argv.slice(2);
  for (let r = Number(from); r < Number(from) + Number(reps); r++) {
    const out = await liveNotes(r, style === "passing").catch((e: unknown) => ({ rep: r, error: String(e) }));
    console.log(JSON.stringify(out));
  }
}

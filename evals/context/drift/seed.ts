import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withTempConfig } from "../../graph/arms.ts";
import { startFakeModel } from "./fake-model.ts";
import { writeBulk } from "./bulk-gen.ts";
import { MODEL, scriptTurns, type DriftVariant, type ScriptTurn } from "./scripts.ts";
import { scriptTurnsLarge } from "./scripts-large.ts";
import { openDriver, runTurn, withEnv } from "./session-driver.ts";

export const DRIFT_DIR = import.meta.dir;
export const OUT = join(DRIFT_DIR, "out");

export type HistorySize = "small" | "large";

export const PRELOAD = `--preload ${join(DRIFT_DIR, "..", "governor-preload.ts").replaceAll("\\", "/")}`;

export function turnsFor(variant: DriftVariant, size: HistorySize): ScriptTurn[] {
  return size === "large" ? scriptTurnsLarge(variant) : scriptTurns(variant);
}

export interface SeedMeta {
  variant: DriftVariant;
  size: HistorySize;
  lastRequestChars: number;
  sessionId: string;
  projectRoot: string;
  checkpointId: number;
}

export function seedDir(variant: DriftVariant, size: HistorySize = "small"): string {
  return join(OUT, size === "large" ? `seed-${variant}-large` : `seed-${variant}`);
}

async function git(args: string[], cwd: string): Promise<void> {
  const p = Bun.spawn(["git", "-c", "user.name=eval", "-c", "user.email=eval@example.test", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  if ((await p.exited) !== 0) throw new Error(`git ${args.join(" ")} failed: ${await new Response(p.stderr).text()}`);
}

export async function buildWorkspace(dir: string, size: HistorySize = "small"): Promise<void> {
  rmSync(dir, { recursive: true, force: true });
  cpSync(join(DRIFT_DIR, "fixture"), dir, { recursive: true });
  if (size === "large") writeBulk(dir);
  await git(["init", "-q", "-b", "main"], dir);
  await git(["add", "-A"], dir);
  await git(["commit", "-q", "-m", "initial"], dir);
}

export async function seed(variant: DriftVariant, size: HistorySize = "small"): Promise<SeedMeta> {
  const root = seedDir(variant, size);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const ws = join(root, "ws");
  const stateDir = join(root, "state");
  await buildWorkspace(ws, size);
  const turns = turnsFor(variant, size);
  const fake = startFakeModel({ turns });
  try {
    const sessionId = await withTempConfig({}, (cfg) => withEnv({ OPENCODE_GO_BASE_URL: fake.url, KOICHI_USER_CONFIG: cfg, M6_EFFECTIVE_WINDOW: "1000000", BUN_OPTIONS: PRELOAD }, async () => {
      const d = await openDriver(stateDir);
      try {
        const created = await d.client.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: ws, mode: "auto", model: MODEL });
        const sessionId = created.session.sessionId;
        await d.client.request("sessions.subscribe", { sessionId });
        for (const [i, t] of turns.entries()) {
          const end = await runTurn(d, sessionId, t.user, 120_000);
          if (end === null || end.status !== "succeeded") throw new Error(`seed turn ${i} ended ${end?.status ?? "not started"}`);
          if ((fake.served.get(i) ?? -1) !== t.steps.length - 1) throw new Error(`seed turn ${i} served ${fake.served.get(i) ?? -1} of ${t.steps.length - 1} steps`);
        }
        if (fake.unmatched > 0) throw new Error(`fake model got ${fake.unmatched} unmatched requests`);
        return sessionId;
      } finally {
        await d.close();
      }
    }));
    const db = new Database(join(stateDir, "harness.db"));
    const row = db.query("SELECT max(id) id FROM checkpoints WHERE run_id LIKE ?").get(`${sessionId}-t%`) as { id: number | null };
    const rewrites = db.query("SELECT count(*) n FROM events WHERE run_id LIKE ? AND kind = 'transcript.rewrite'").get(`${sessionId}-t%`) as { n: number };
    db.close();
    if (row.id === null) throw new Error("seed left no checkpoint");
    if (rewrites.n > 0) throw new Error(`seed history was rewritten ${rewrites.n} times`);
    if (fake.spilled > 0) throw new Error(`${fake.spilled} seed requests carried a spilled tool output`);
    const meta: SeedMeta = { variant, size, lastRequestChars: fake.lastChars, sessionId, projectRoot: ws, checkpointId: row.id };
    writeFileSync(join(root, "meta.json"), JSON.stringify(meta, null, 2));
    return meta;
  } finally {
    fake.stop();
    if (existsSync(ws)) cpSync(ws, join(root, "ws-snapshot"), { recursive: true });
  }
}

if (import.meta.main) {
  const size = (process.argv[3] ?? "small") as HistorySize;
  for (const v of (process.argv[2] ?? "drift,control").split(",") as DriftVariant[]) console.log(JSON.stringify(await seed(v, size)));
}

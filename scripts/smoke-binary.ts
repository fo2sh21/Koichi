import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { KOICHI_VERSION } from "../src/runtime/version.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXE = process.argv[2] ?? join(REPO_ROOT, "dist", "koichi-win-x64.exe");

function run(exe: string, args: string[], cwd: string, timeoutMs = 90000): { code: number; out: string; err: string } {
  const r = spawnSync(exe, args, { cwd, encoding: "utf8", timeout: timeoutMs });
  if (r.error) throw new Error(`spawn ${args[0]} failed: ${String(r.error)}`);
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function check(name: string, cond: boolean, detail: string): void {
  if (!cond) throw new Error(`smoke FAIL ${name}: ${detail}`);
  console.log(`smoke ok ${name}`);
}

const tmpRoots: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

function manifest(nodes: unknown[], allowedTools: string[]): string {
  return JSON.stringify({
    id: "smoke",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "n1",
    planEnvelope: { allowedTools, maxEffectClass: "file_write" },
    nodes: [...nodes, { id: "stop", kind: "stop", stopDisposition: "succeeded" }],
    edges: [{ from: "n1", to: "stop" }],
  });
}

if (!existsSync(EXE)) throw new Error(`binary not found: ${EXE}`);

const iso = tempDir("koichi-smoke-iso-");
cpSync(EXE, join(iso, "koichi-win-x64.exe"));
const v = run(join(iso, "koichi-win-x64.exe"), ["--version"], iso);
check("copy-alone-version", v.code === 0 && v.out.trim() === KOICHI_VERSION, `code=${v.code} out=${JSON.stringify(v.out)}`);
const h = run(join(iso, "koichi-win-x64.exe"), ["--help"], iso);
check("copy-alone-help", h.code === 0 && h.out.includes("usage: koichi"), `code=${h.code}`);

const proj = tempDir("koichi-smoke-proj-");
const state = tempDir("koichi-smoke-state-");
writeFileSync(join(proj, "a.ts"), "export const x: number = 1;\n");

writeFileSync(join(proj, "bad.json"), manifest([{
  id: "n1", kind: "act", tool: "edit_file",
  args: { path: "a.ts", old_string: "= 1;", new_string: "= ;;;" },
}], ["edit_file"]));
const badRun = run(EXE, ["run", join(proj, "bad.json"), "--state-dir", state, "--project-root", proj], proj);
const badJson = JSON.parse(badRun.out) as { status: string; reason?: string };
check("ast-gate-refuses", badRun.code === 1 && badJson.status === "failed" && (badJson.reason ?? "").includes("break the syntax"), `code=${badRun.code} reason=${JSON.stringify(badJson.reason)}`);
check("ast-gate-file-unchanged", readFileSync(join(proj, "a.ts"), "utf8") === "export const x: number = 1;\n", "a.ts was modified");

const good = manifest([{
  id: "n1", kind: "act", tool: "edit_file",
  args: { path: "a.ts", old_string: "= 1;", new_string: "= 2;" },
}], ["edit_file"]);
writeFileSync(join(proj, "good.json"), good);
const goodRun = run(EXE, ["run", join(proj, "good.json"), "--state-dir", state, "--project-root", proj], proj);
check("ast-gate-allows", goodRun.code === 0 && readFileSync(join(proj, "a.ts"), "utf8") === "export const x: number = 2;\n", `code=${goodRun.code}`);

const usage = run(EXE, ["exec"], proj);
check("exec-usage", usage.code === 3 && usage.err.includes("usage: cli.ts exec"), `code=${usage.code} err=${JSON.stringify(usage.err.slice(0, 120))}`);

const offline = run(EXE, ["exec", "say hi", "--no-daemon", "--state-dir", state, "--project-root", proj], proj);
check("exec-offline", offline.code === 1 && (offline.out + offline.err).includes("turn failed"), `code=${offline.code}`);

const doc = run(EXE, ["doctor", "--json", "--state-dir", state], proj);
const docJson = JSON.parse(doc.out) as { sessionId?: unknown };
check("doctor-json", typeof docJson.sessionId === "string" && docJson.sessionId.length > 0, `code=${doc.code} out=${doc.out.slice(0, 120)}`);

const serveState = tempDir("koichi-smoke-serve-");
const serve = run(EXE, ["serve", "--state-dir", join(serveState, "st"), "--idle-exit-ms", "2000"], serveState, 60000);
check("serve-idle-exit", serve.code === 0 && existsSync(join(serveState, "st", "harness.db")), `code=${serve.code}`);

const manifestPath = join(REPO_ROOT, "dist", "manifest.json");
if (existsSync(manifestPath)) {
  const m = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    version: string; builtAt: string;
    assets: { platform: string; file: string; size: number; sha256: string }[];
  };
  const bytes = readFileSync(EXE);
  const sum = createHash("sha256").update(bytes).digest("hex");
  const a = m.assets[0];
  check("manifest-matches", m.version === KOICHI_VERSION && a.platform === "win-x64" && a.size === bytes.length && a.sha256 === sum, JSON.stringify(a).slice(0, 160));
}

for (const dir of tmpRoots) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}
console.log("smoke PASS");

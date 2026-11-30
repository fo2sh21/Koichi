import { appendFileSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { realRun, type RunFn } from "./repos.ts";

export interface WorkspaceHandle {
  dir: string;
  junctions: string[];
}

export interface CreateWorkspaceOpts {
  baseDir: string;
  commit: string;
  shared: string[];
  taskDir?: string;
  applyPatch?: boolean;
  wsSetup?: string[][];
  run?: RunFn;
  extract?: (baseDir: string, commit: string, ws: string) => Promise<void>;
}

const PRIVATE_CACHES = new Set([".cache", ".vite", ".vite-temp", ".vitest", ".vitest-cache"]);

function isInside(inner: string, outer: string): boolean {
  const rel = relative(outer, inner);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function followsDir(p: string): boolean {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

function overlayEntry(baseEntry: string, wsEntry: string, baseDir: string, wsDir: string, sharedRoot: string, junctions: string[]): void {
  const st = lstatSync(baseEntry);
  if (st.isSymbolicLink()) {
    const resolved = resolve(dirname(baseEntry), readlinkSync(baseEntry));
    if (isInside(resolved, baseDir) && !isInside(resolved, sharedRoot) && resolved !== sharedRoot) {
      symlinkSync(join(wsDir, relative(baseDir, resolved)), wsEntry, "junction");
      junctions.push(wsEntry);
      return;
    }
    if (followsDir(resolved)) {
      symlinkSync(baseEntry, wsEntry, "junction");
      junctions.push(wsEntry);
    } else {
      try {
        linkSync(baseEntry, wsEntry);
      } catch {
        copyFileSync(baseEntry, wsEntry);
      }
    }
    return;
  }
  if (st.isDirectory()) {
    symlinkSync(baseEntry, wsEntry, "junction");
    junctions.push(wsEntry);
    return;
  }
  try {
    linkSync(baseEntry, wsEntry);
  } catch {
    copyFileSync(baseEntry, wsEntry);
  }
}

function overlaySharedDir(baseDir: string, wsDir: string, d: string, junctions: string[], notes: string[]): void {
  const src = join(baseDir, d);
  if (!existsSync(src)) {
    notes.push(`shared dir ${JSON.stringify(d)} missing in base, skipped`);
    return;
  }
  const dest = join(wsDir, d);
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src)) {
    const baseEntry = join(src, entry);
    const wsEntry = join(dest, entry);
    if (existsSync(wsEntry)) continue;
    if (PRIVATE_CACHES.has(entry)) {
      mkdirSync(wsEntry, { recursive: true });
      continue;
    }
    try {
      if (lstatSync(baseEntry).isDirectory() && entry.startsWith("@")) {
        mkdirSync(wsEntry, { recursive: true });
        for (const child of readdirSync(baseEntry)) {
          if (existsSync(join(wsEntry, child))) continue;
          try {
            overlayEntry(join(baseEntry, child), join(wsEntry, child), baseDir, wsDir, src, junctions);
          } catch (err) {
            notes.push(`overlay ${d}/${entry}/${child} failed: ${String(err).slice(0, 200)}`);
          }
        }
        continue;
      }
      overlayEntry(baseEntry, wsEntry, baseDir, wsDir, src, junctions);
    } catch (err) {
      notes.push(`overlay ${d}/${entry} failed: ${String(err).slice(0, 200)}`);
    }
  }
}

export function fingerprintShared(baseDir: string, shared: string[]): string {
  const lines: string[] = [];
  const entryLine = (p: string, label: string): void => {
    try {
      const st = lstatSync(p);
      let target = "-";
      if (st.isSymbolicLink()) {
        try {
          target = readlinkSync(p);
        } catch {
          target = "?";
        }
      }
      lines.push(`${label} mtime=${st.mtimeMs} target=${target}`);
    } catch {
      lines.push(`${label} missing`);
    }
  };
  for (const d of shared) {
    const src = join(baseDir, d);
    if (!existsSync(src)) {
      lines.push(`${d}:missing`);
      continue;
    }
    let entries: string[];
    try {
      entries = readdirSync(src).sort();
    } catch {
      lines.push(`${d}:unreadable`);
      continue;
    }
    for (const entry of entries) {
      if (PRIVATE_CACHES.has(entry)) continue;
      const p = join(src, entry);
      entryLine(p, `${d}/${entry}`);
      try {
        const st = lstatSync(p);
        if (entry.startsWith("@") && st.isDirectory() && !st.isSymbolicLink()) {
          for (const child of readdirSync(p).sort()) entryLine(join(p, child), `${d}/${entry}/${child}`);
        }
      } catch {
      }
    }
  }
  return lines.join("\n");
}

export async function extractArchive(baseDir: string, commit: string, ws: string): Promise<void> {
  const gitProc = Bun.spawn(["git", "-C", baseDir, "archive", commit], { cwd: baseDir, stdout: "pipe", stderr: "pipe" });
  const tarProc = Bun.spawn(["tar", "-x", "-C", ws.replaceAll("\\", "/")], { cwd: ws, stdin: gitProc.stdout, stdout: "pipe", stderr: "pipe" });
  const [gitErr, tarErr, gitCode, tarCode] = await Promise.all([
    new Response(gitProc.stderr).text(),
    new Response(tarProc.stderr).text(),
    gitProc.exited,
    tarProc.exited,
  ]);
  if (gitCode !== 0) throw new Error(`git archive failed: ${gitErr.slice(0, 500)}`);
  if (tarCode !== 0) throw new Error(`tar extract failed: ${tarErr.slice(0, 500)}`);
}

export async function createWorkspace(taskId: string, runIndex: number, opts: CreateWorkspaceOpts): Promise<WorkspaceHandle & { notes: string[] }> {
  const run = opts.run ?? realRun;
  const extract = opts.extract ?? extractArchive;
  const rand = Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0");
  const ws = join(tmpdir(), `koichi-ws-${taskId}-${runIndex}-${rand}`);
  const junctions: string[] = [];
  const notes: string[] = [];
  const abort = async (err: unknown): Promise<never> => {
    notes.push(`create failed: ${String(err).slice(0, 500)}`);
    await cleanupWorkspace({ dir: ws, junctions });
    throw new Error(notes[notes.length - 1]);
  };
  try {
    mkdirSync(ws, { recursive: true });
    await extract(opts.baseDir, opts.commit, ws);
    if (opts.taskDir !== undefined && opts.applyPatch !== false) {
      const patch = join(opts.taskDir, "setup.patch");
      if (existsSync(patch)) {
        const applied = await run(["git", "apply", "--whitespace=nowarn", patch], ws);
        if (applied.exitCode !== 0) throw new Error(`setup.patch failed: ${applied.stderr.slice(0, 500)}`);
      }
    }
    const seq: string[][] = [
      ["git", "init", "-q"],
      ["git", "add", "-A"],
      ["git", "-c", "user.name=dev", "-c", "user.email=dev@example.invalid", "commit", "-qm", "Initial commit"],
    ];
    for (const argv of seq) {
      const r = await run(argv, ws);
      if (r.exitCode !== 0) throw new Error(`${JSON.stringify(argv)} failed: ${r.stderr.slice(0, 500)}`);
    }
    for (const d of opts.shared) overlaySharedDir(opts.baseDir, ws, d, junctions, notes);
    appendFileSync(join(ws, ".git", "info", "exclude"), `${opts.shared.map((d) => `/${d}/`).join("\n")}\n/.venv/\n`);
    for (const argv of opts.wsSetup ?? []) {
      const r = await run(argv, ws);
      if (r.exitCode !== 0) throw new Error(`wsSetup ${JSON.stringify(argv)} failed: ${r.stderr.slice(0, 500)}`);
    }
    return { dir: ws, junctions, notes };
  } catch (err) {
    return abort(err);
  }
}

export async function cleanupWorkspace(handle: WorkspaceHandle): Promise<string[]> {
  const notes: string[] = [];
  for (const j of handle.junctions) {
    try {
      rmSync(j, { force: true });
    } catch (err) {
      notes.push(`junction cleanup ${j} failed: ${String(err).slice(0, 200)}`);
    }
  }
  if (notes.length > 0) {
    notes.push(`workspace ${handle.dir} kept: recursive removal would follow a junction into the shared dir`);
    return notes;
  }
  try {
    rmSync(handle.dir, { recursive: true, force: true });
  } catch (err) {
    notes.push(`workspace removal ${handle.dir} failed: ${String(err).slice(0, 200)}`);
  }
  return notes;
}

export function resolveInWs(ws: string, p: string): string {
  return realpathSync(join(ws, p));
}

import type { ToolRegistry } from "../tools/registry.ts";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { readBlob, sha256Hex } from "../core/state-dir.ts";
import { diffTrees, type TreeChange } from "../core/store/diff.ts";
import { check } from "../gateway/gateway.ts";
import { repoTopLevelSync } from "../tools/git/repo-top.ts";
import {
  type CheckpointRecord,
  parseCheckpointId,
  projectRootReal,
  queryCheckpoints,
  requireProjectCheckpoint,
  requireTree,
  verifiedElsewhere,
} from "./checkpoint-load.ts";
import type { CommandResult } from "./checkpoint-cmd.ts";
import { openLandGit, type LandGit } from "./land-git.ts";
import { stripGlobalFlags } from "./store-cmd.ts";
import { treePatch } from "./tree-patch.ts";

export interface LandContext {
  db: Database;
  registry: ToolRegistry;
  stateDir: string;
  projectRoot: string;
  confirm?: (question: string) => Promise<boolean>;
}

const USAGE = "usage: cli.ts checkpoint land <id> (--patch [file] | --commit [--message text] [--force] [--yes])";

function runBase(db: Database, c: CheckpointRecord): CheckpointRecord {
  const base = queryCheckpoints(db, "WHERE c.run_id = ? AND c.tree_ref IS NOT NULL ORDER BY c.id ASC LIMIT 1", [c.runId])[0];
  if (!base || base.id === c.id) throw new Error(`checkpoint ${c.id} is its run's base; nothing to land`);
  if (base.expired) throw new Error(`the run's base checkpoint ${base.id} has expired`);
  return base;
}

function verifierTrailer(db: Database, c: CheckpointRecord): string {
  try {
    const v = c.verifier ? (JSON.parse(c.verifier) as { ok?: unknown; label?: unknown }) : null;
    if (v && typeof v.ok === "boolean") return typeof v.label === "string" ? v.label : v.ok ? "PASS" : "FAIL";
  } catch {}
  const other = verifiedElsewhere(db, c)[0];
  return other ? `${other.label} (same tree as checkpoint ${other.checkpointId})` : "none";
}

function diskSha(abs: string): string | null {
  try {
    if (!lstatSync(abs).isFile()) return "not-a-file";
    return sha256Hex(readFileSync(abs));
  } catch {
    return null;
  }
}

export async function ttyConfirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

function headEntries(git: LandGit, repoRels: string[], treeish = "HEAD"): Map<string, { mode: string; oid: string }> {
  const out = new Map<string, { mode: string; oid: string }>();
  for (let i = 0; i < repoRels.length; i += 200) {
    const raw = git.ok(["--literal-pathspecs", "ls-tree", "-z", "--full-tree", treeish, "--", ...repoRels.slice(i, i + 200)]);
    for (const rec of raw.split("\0")) {
      const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(rec);
      if (m) out.set(m[4]!, { mode: m[1]!, oid: m[3]! });
    }
  }
  return out;
}

function landPatch(ctx: LandContext, c: CheckpointRecord, base: CheckpointRecord, file: string | undefined): CommandResult {
  const p = treePatch(ctx.stateDir, base.treeRef!, requireTree(c));
  const meta = { checkpointId: c.id, base: base.id, files: p.files, notInPatch: p.notInPatch };
  if (file === undefined) return { exitCode: 0, output: p.text };
  writeFileSync(resolve(file), p.text);
  return { exitCode: 0, output: { ...meta, patch: resolve(file) } };
}

async function landCommit(
  ctx: LandContext,
  c: CheckpointRecord,
  base: CheckpointRecord,
  rootReal: string,
  opts: { message: string; force: boolean; yes: boolean },
): Promise<CommandResult> {
  const changes = diffTrees(ctx.stateDir, base.treeRef!, requireTree(c));
  const stored = (x: TreeChange) => x.before?.kind !== "s" && x.after?.kind !== "s";
  const unsafe = (rel: string): string | null =>
    /[\u0000-\u001f\u007f]/.test(rel) ? "control character in path" : rel.split("/").some((seg) => [".git", "git~1"].includes(seg.toLowerCase())) ? "git metadata path" : null;
  const landable = changes.filter((x) => stored(x) && unsafe(x.rel) === null);
  const notLanded = changes
    .filter((x) => !landable.includes(x))
    .map((x) => ({ path: x.rel, reason: stored(x) ? unsafe(x.rel)! : "not stored in the checkpoint" }));
  if (landable.length === 0) throw new Error(`checkpoint ${c.id} has no stored file changes since the run's base`);
  const top = repoTopLevelSync(ctx.projectRoot, rootReal);
  if (top === null) throw new Error("the project is not inside a git repository");
  const prefix = relative(top, rootReal).replace(/\\/g, "/");
  if (prefix.startsWith("..")) throw new Error("the project root is outside its git top level");
  const repoRel = (rel: string) => (prefix === "" ? rel : `${prefix}/${rel}`);

  const changedOnDisk = landable
    .filter((x) => diskSha(join(rootReal, ...x.rel.split("/"))) !== (x.after?.hash ?? null))
    .map((x) => x.rel);
  if (changedOnDisk.length > 0 && !opts.force) {
    throw new Error(`files changed on disk since checkpoint ${c.id}: ${changedOnDisk.slice(0, 10).join(", ")}; pass --force to land anyway`);
  }

  const rels = landable.map((x) => x.rel);
  const verdicts = [];
  for (let i = 0; i < rels.length; i += 500) {
    verdicts.push(check("git_commit", { message: opts.message, paths: rels.slice(i, i + 500) }, { mode: "build", projectRoot: ctx.projectRoot, stateDir: ctx.stateDir, registry: ctx.registry }));
  }
  const v = verdicts.find((x) => x.verdict === "deny") ?? verdicts.find((x) => x.verdict === "ask") ?? verdicts[0]!;
  if (v.verdict === "deny") throw new Error(`land refused: ${v.reason}`);
  if (v.verdict === "ask" && !opts.yes) {
    const confirm = ctx.confirm ?? ttyConfirm;
    if (!(await confirm(`Create branch koichi/land-${c.id} with ${rels.length} file(s) from checkpoint ${c.id}?`))) {
      throw new Error("land needs approval: confirm at the prompt or pass --yes");
    }
  }

  const dir = join(ctx.stateDir, "land");
  mkdirSync(dir, { recursive: true });
  const indexFile = join(dir, `${c.id}-${process.pid}-${Date.now()}.index`);
  try {
    const git = await openLandGit({ projectRoot: ctx.projectRoot, cwd: top, stateDir: ctx.stateDir, indexFile });
    const head = git.run(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    if (head.status !== 0) throw new Error("the repository has no commits yet (unborn HEAD)");
    const headOid = head.stdout.toString("utf8").trim();
    const zero = "0".repeat(headOid.length);
    const ref = `refs/heads/koichi/land-${c.id}`;
    if (git.run(["rev-parse", "--verify", "-q", ref]).status === 0) throw new Error(`branch koichi/land-${c.id} already exists`);

    const inHead = headEntries(git, landable.map((x) => repoRel(x.rel)));
    const conflicts: string[] = [];
    const rawBytes = new Set<string>();
    for (const x of landable) {
      const h = inHead.get(repoRel(x.rel));
      if (h && h.mode !== "100644" && h.mode !== "100755") throw new Error(`${x.rel} is not a regular file in HEAD (mode ${h.mode})`);
      if (x.before === null || x.before.hash === null) {
        if (h) conflicts.push(x.rel);
        continue;
      }
      const bytes = readBlob(ctx.stateDir, x.before.hash);
      if (h?.oid === git.ok(["hash-object", "--stdin", `--path=${repoRel(x.rel)}`], bytes)) continue;
      if (h?.oid === git.ok(["hash-object", "--stdin", "--no-filters"], bytes)) rawBytes.add(x.rel);
      else conflicts.push(x.rel);
    }
    if (conflicts.length > 0 && !opts.force) {
      throw new Error(`HEAD differs from the run's base for: ${conflicts.slice(0, 10).join(", ")}; pass --force to overwrite them in the new branch`);
    }

    git.ok(["read-tree", "HEAD"]);
    const lines: string[] = [];
    for (const x of landable) {
      const path = repoRel(x.rel);
      if (x.after === null || x.after.hash === null) {
        lines.push(`0 ${zero}\t${path}`);
        continue;
      }
      const how = rawBytes.has(x.rel) ? "--no-filters" : `--path=${path}`;
      const oid = git.ok(["hash-object", "-w", "--stdin", how], readBlob(ctx.stateDir, x.after.hash));
      lines.push(`${inHead.get(path)?.mode ?? "100644"} ${oid}\t${path}`);
    }
    git.ok(["update-index", "-z", "--index-info"], `${lines.join("\0")}\0`);
    const tree = git.ok(["write-tree"]);
    const landed = headEntries(git, landable.map((x) => repoRel(x.rel)), tree);
    const missing = landable.filter((x) => landed.has(repoRel(x.rel)) !== (x.after !== null && x.after.hash !== null)).map((x) => x.rel);
    if (missing.length > 0) throw new Error(`git did not take these paths: ${missing.slice(0, 10).join(", ")}`);
    if (tree === git.ok(["rev-parse", "HEAD^{tree}"])) throw new Error("HEAD already has these files; nothing to land");
    const message = [
      opts.message.replace(/\0/g, "").trim(),
      "",
      `Koichi-Run-Id: ${c.runId}`,
      `Koichi-Checkpoint-Id: ${c.id}`,
      `Koichi-Verifier: ${verifierTrailer(ctx.db, c)}`,
      "",
    ].join("\n");
    const commit = git.ok(["commit-tree", "--no-gpg-sign", tree, "-p", headOid, "-F", "-"], message);
    git.ok(["update-ref", "-m", `koichi land ${c.id}`, ref, commit, zero]);
    return {
      exitCode: 0,
      output: {
        branch: `koichi/land-${c.id}`,
        commit,
        parent: headOid,
        base: base.id,
        files: rels,
        notLanded,
        ...(opts.force ? { forced: { changedOnDisk, conflicts } } : {}),
      },
    };
  } finally {
    rmSync(indexFile, { force: true });
    rmSync(`${indexFile}.lock`, { force: true });
  }
}

export async function runLand(rawArgs: string[], ctx: LandContext): Promise<CommandResult> {
  const args = stripGlobalFlags(rawArgs);
  const id = parseCheckpointId(args.shift(), USAGE);
  const patchAt = args.indexOf("--patch");
  const commit = args.includes("--commit");
  if ((patchAt === -1) === !commit) throw new Error(USAGE);
  const rootReal = projectRootReal(ctx.projectRoot);
  const { c } = requireProjectCheckpoint(ctx.db, ctx.stateDir, id, rootReal);
  requireTree(c);
  const base = runBase(ctx.db, c);
  if (patchAt !== -1) {
    const file = args[patchAt + 1];
    const rest = args.filter((_, i) => i !== patchAt && !(file !== undefined && i === patchAt + 1));
    if (rest.length > 0) throw new Error(USAGE);
    return landPatch(ctx, c, base, file);
  }
  const mi = args.indexOf("--message");
  const message = mi === -1 ? `Land checkpoint ${id}` : args[mi + 1];
  if (message === undefined || message.trim() === "") throw new Error(USAGE);
  const known = new Set(["--commit", "--force", "--yes"]);
  const valueAt = mi === -1 ? -1 : mi + 1;
  if (args.some((a, i) => !known.has(a) && i !== mi && i !== valueAt)) throw new Error(USAGE);
  return landCommit(ctx, c, base, rootReal, { message, force: args.includes("--force"), yes: args.includes("--yes") });
}

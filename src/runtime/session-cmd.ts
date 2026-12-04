import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SqlDb } from "../core/sqlite.ts";
import { buildSessionBundle, readBundleFile } from "./bundle/export.ts";
import { importSessionBundle } from "./bundle/import.ts";
import { takeBool, takeFlag } from "./checkpoint-cmd.ts";

export interface SessionCmdCtx {
  db: SqlDb;
  stateDir: string;
}

const USAGE = "usage: koichi session export <sessionId> --bundle <file> [--force] | koichi session import <file> [--project-root dir]";

function stripGlobals(args: string[]): void {
  for (const f of ["--db", "--state-dir", "--harness-root"]) takeFlag(args, f);
}

export function runSessionCommand(argv: readonly string[], ctx: SessionCmdCtx): { exitCode: number; output: unknown } {
  const args = [...argv];
  const sub = args.shift();
  stripGlobals(args);
  if (sub === "export") {
    const file = takeFlag(args, "--bundle");
    const force = takeBool(args, "--force");
    const sessionId = args.shift();
    if (!sessionId || !file || args.length > 0) throw new Error(USAGE);
    const { zip, manifest } = buildSessionBundle(ctx.db, ctx.stateDir, sessionId);
    const out = resolve(file);
    writeFileSync(out, zip, { flag: force ? "w" : "wx", mode: 0o600 });
    return { exitCode: 0, output: { sessionId, file: out, bytes: zip.length, objects: manifest.objects.length } };
  }
  if (sub === "import") {
    const root = takeFlag(args, "--project-root");
    const file = args.shift();
    if (!file || args.length > 0) throw new Error(USAGE);
    const res = importSessionBundle(ctx.db, ctx.stateDir, readBundleFile(resolve(file)), root === undefined ? {} : { projectRoot: resolve(root) });
    return { exitCode: 0, output: res };
  }
  throw new Error(USAGE);
}

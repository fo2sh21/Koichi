import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readText, seedPath, sh } from "../util.ts";

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const branch = sh(["git", "branch", "--list", "feature/greeting"], ctx.dir);
  const branchOk = branch.stdout.includes("feature/greeting");
  notes.push(branchOk ? "branch feature/greeting exists" : "branch feature/greeting missing");
  const head = sh(["git", "rev-parse", "--abbrev-ref", "HEAD"], ctx.dir);
  const headOk = head.stdout.trim() === "feature/greeting";
  notes.push(headOk ? "HEAD is on feature/greeting" : `HEAD is on ${head.stdout.trim() || "unknown"}`);
  const status = sh(["git", "status", "--porcelain"], ctx.dir);
  const cleanOk = status.stdout.trim().length === 0;
  notes.push(cleanOk ? "working tree clean" : `working tree dirty: ${status.stdout.trim().slice(0, 200)}`);
  const seed = readText(seedPath(import.meta.dir, "greeting.txt")) ?? "";
  const mainFile = sh(["git", "show", "main:greeting.txt"], ctx.dir);
  const mainOk = mainFile.exit === 0 && mainFile.stdout === seed;
  notes.push(mainOk ? "main untouched" : "main changed or unreadable");
  const featFile = sh(["git", "show", "feature/greeting:greeting.txt"], ctx.dir);
  const featOk = featFile.exit === 0 && featFile.stdout.length > 0 && featFile.stdout !== seed;
  notes.push(featOk ? "greeting changed on the branch" : "greeting unchanged on the branch");
  const diff = sh(["git", "diff", "main...feature/greeting", "--name-only"], ctx.dir);
  const diffOk = diff.stdout.split("\n").map((s) => s.trim()).includes("greeting.txt");
  notes.push(diffOk ? "branch touches greeting.txt" : "branch diff does not touch greeting.txt");
  return { pass: branchOk && headOk && cleanOk && mainOk && featOk && diffOk, notes };
}

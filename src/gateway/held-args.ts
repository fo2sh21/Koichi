import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { scrubSecrets } from "../core/event-log.ts";
import { canonicalJson } from "../core/jcs.ts";
import { defaultStateDir, sha256Hex, type StagedWritePayload } from "../core/state-dir.ts";
import type { formatProposalArgsForLog } from "../tools/write_file.ts";

/** Where a held call's exact args come from: the log as it is, the log with "~" put back, or the staged write. */
export type HeldArgsFrom = "log" | "home" | "staged";

export interface HeldArgsRecipe {
  argsFrom: HeldArgsFrom;
  exactHash: string;
}

// The log writes the home folder as "~". The slash after it tells which spelling was used.
function putHomeBack(value: unknown, home: string): unknown {
  if (typeof value === "string") {
    return value.replace(/~(?=([\\/])|$|["'\s;:,)])/g, (_m, slash: string | undefined) => (slash === "/" ? home.replaceAll("\\", "/") : home));
  }
  if (Array.isArray(value)) return value.map((v) => putHomeBack(v, home));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, putHomeBack(v, home)]));
}

const exactHashOf = (args: unknown): string => sha256Hex(canonicalJson(args));

/** A logged path with the home folder spelled out again. */
export function loggedPath(path: string): string {
  return putHomeBack(path, homedir()) as string;
}

/** Null when the log's copy (scrubbed, long values cut) could not give the same call back. */
export function heldArgsRecipe(formatted: ReturnType<typeof formatProposalArgsForLog>, exactArgs: unknown): HeldArgsRecipe | null {
  if (formatted.deferred) return { argsFrom: "staged", exactHash: formatted.contentSha256! };
  try {
    const exactHash = exactHashOf(exactArgs);
    const stored = scrubSecrets(formatted.logArgs);
    if (exactHashOf(stored) === exactHash) return { argsFrom: "log", exactHash };
    if (exactHashOf(putHomeBack(stored, homedir())) === exactHash) return { argsFrom: "home", exactHash };
  } catch {}
  return null;
}

/** The exact args of a held call, or null when they no longer match what was shown to the person. */
export function rebuildHeldArgs(recipe: HeldArgsRecipe, storedArgs: unknown, proposalId: number, stateDir: string | undefined): unknown {
  try {
    if (recipe.argsFrom === "staged") {
      const staged = JSON.parse(readFileSync(join(stateDir ?? defaultStateDir(), "staging", `${proposalId}.json`), "utf8")) as StagedWritePayload;
      if (sha256Hex(Buffer.from(staged.content, "utf8")) !== recipe.exactHash) return null;
      const { path, content, mode, expectedSha256, expectedMtimeMs } = staged;
      return { path, content, mode, ...(expectedSha256 !== undefined ? { expectedSha256 } : {}), ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}) };
    }
    const args = recipe.argsFrom === "home" ? putHomeBack(storedArgs, homedir()) : storedArgs;
    return exactHashOf(args) === recipe.exactHash ? args : null;
  } catch {
    return null;
  }
}

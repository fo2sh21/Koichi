import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { actingProgram, countsAsPerson } from "../core/person.ts";
import { writeTmpThenRename } from "../core/state-dir.ts";
import { NotAPersonError } from "../outside/approvals.ts";
import { withStateLock } from "../outside/approvals-lock.ts";

export interface AllowedBy {
  clientId: string;
  name: string;
  kind: "human" | "agent";
  scopes: readonly string[];
  projects?: readonly string[];
  actsAsUser?: boolean;
}

export interface AllowedTool {
  tool: string;
  defHash: string;
  by: { clientId: string; name: string; program?: string; actsAsUser?: true };
  at: string;
}

export interface AllowedTools {
  isAllowed(tool: string, defHash: string): boolean;
  allow(input: { tool: string; defHash: string; by: AllowedBy }): AllowedTool;
  forget(tool: string): boolean;
  list(): AllowedTool[];
}

const MAX_ALLOWED_BYTES = 1024 * 1024;
const MAX_TOOL_CHARS = 500;
const MAX_HASH_CHARS = 200;
const LOCK_FILE = "mcp-allowed.lock";
const LOCK_MESSAGE = "the always-allow list is locked by another Koichi process; try again in a moment";

const BySchema = z.strictObject({
  clientId: z.string(),
  name: z.string(),
  program: z.string().min(1).max(256).optional(),
  actsAsUser: z.literal(true).optional(),
});
const EntrySchema = z.object({
  tool: z.string().min(1).max(MAX_TOOL_CHARS),
  defHash: z.string().min(1).max(MAX_HASH_CHARS),
  by: BySchema,
  at: z.string(),
});
const FileSchema = z.object({ version: z.literal(1), tools: z.array(EntrySchema) });
type FileState = z.infer<typeof FileSchema>;

export function allowedToolsPath(stateDir: string): string {
  return join(stateDir, "mcp", "allowed.json");
}

function damaged(path: string): Error {
  return new Error(`Koichi cannot read the always-allow list ${path}: the file is damaged. Fix or remove it.`);
}

function readState(path: string): FileState {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return { version: 1, tools: [] };
    throw damaged(path);
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_ALLOWED_BYTES) throw damaged(path);
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    const parsed = FileSchema.safeParse(raw);
    if (!parsed.success) throw new Error("invalid");
    return parsed.data;
  } catch {
    throw damaged(path);
  }
}

function writeState(path: string, state: FileState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tools = [...state.tools].sort((a, b) => (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0));
  const data = Buffer.from(`${JSON.stringify({ version: 1, tools }, null, 2)}\n`, "utf8");
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeTmpThenRename(tmp, path, data, 0o600);
}

function checkBy(by: AllowedBy): { clientId: string; name: string; program?: string; actsAsUser?: true } {
  if (!by || typeof by !== "object" || typeof by.clientId !== "string" || typeof by.name !== "string") {
    throw new Error("the person allowing a tool is not known");
  }
  if (!countsAsPerson(by) || !Array.isArray(by.scopes) || !by.scopes.includes("admin")) {
    throw new NotAPersonError("Only a person with admin access can always allow a server tool.");
  }
  if (by.projects !== undefined && by.projects.length > 0) {
    throw new NotAPersonError("Only a person with no folder limit can always allow a server tool.");
  }
  const program = actingProgram(by);
  return { clientId: by.clientId, name: by.name, ...(program !== undefined ? { program, actsAsUser: true as const } : {}) };
}

function checkTool(tool: unknown): string {
  if (typeof tool !== "string" || tool.length === 0 || tool.length > MAX_TOOL_CHARS) {
    throw new Error("the tool name is not valid");
  }
  return tool;
}

function checkHash(defHash: unknown): string {
  if (typeof defHash !== "string" || defHash.length === 0 || defHash.length > MAX_HASH_CHARS) {
    throw new Error("the tool definition hash is not valid");
  }
  return defHash;
}

export function openAllowedTools(stateDir: string, now: () => Date = () => new Date()): AllowedTools {
  const path = allowedToolsPath(stateDir);
  const lock = <T>(fn: () => T): T => withStateLock(stateDir, LOCK_FILE, LOCK_MESSAGE, fn);

  function list(): AllowedTool[] {
    return readState(path).tools.map((entry) => ({
      tool: entry.tool,
      defHash: entry.defHash,
      by: { ...entry.by },
      at: entry.at,
    }));
  }

  return {
    list,

    isAllowed(tool: string, defHash: string): boolean {
      if (typeof tool !== "string" || typeof defHash !== "string") return false;
      try {
        return list().some((entry) => entry.tool === tool && entry.defHash === defHash);
      } catch {
        return false;
      }
    },

    allow(input): AllowedTool {
      const tool = checkTool(input?.tool);
      const defHash = checkHash(input?.defHash);
      const by = checkBy(input.by);
      const entry: AllowedTool = { tool, defHash, by, at: now().toISOString() };
      return lock(() => {
        const state = readState(path);
        const tools = state.tools.filter((existing) => existing.tool !== tool);
        tools.push(entry);
        writeState(path, { version: 1, tools });
        return { ...entry, by: { ...entry.by } };
      });
    },

    forget(tool: string): boolean {
      const name = checkTool(tool);
      return lock(() => {
        const state = readState(path);
        const tools = state.tools.filter((entry) => entry.tool !== name);
        if (tools.length === state.tools.length) return false;
        writeState(path, { version: 1, tools });
        return true;
      });
    },
  };
}

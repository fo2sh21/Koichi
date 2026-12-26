import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Approver } from "../src/outside/approvals.ts";
import type { SkillKey, SkillVersion } from "../src/skills/settings-store.ts";
import type { StoreLock } from "../src/skills/store-file.ts";

// Creates one canonical temp folder for a test file. Pass a list the test file
// empties in afterAll.
export function scratchDirs(dirs: string[]): { base: string; newStateDir: () => string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "skill-stores-")));
  dirs.push(base);
  let count = 0;
  return {
    base,
    newStateDir: () => {
      const dir = join(base, `state-${++count}`);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
  };
}

export const hash = (n: number) => n.toString(16).padStart(64, "0");
export const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();

export const person: Approver = { clientId: "client-1", name: "laptop", kind: "human", scopes: ["read", "admin"] };
export const helperAgent: Approver = { ...person, kind: "agent" };
export const viewer: Approver = { ...person, scopes: ["read"] };
export const lock: StoreLock = (fn) => fn();

export const userKey = (name: string): SkillKey => ({ layer: "user", name });
export const projectKey = (dir: string, name: string): SkillKey => ({ layer: "project", name, dir });
export const userVersion = (name: string, hashValue: string): SkillVersion => ({
  layer: "user",
  name,
  hash: hashValue,
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { openLog } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SLASH_COMMANDS } from "../src/daemon/sessions/commands.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { CommandsListResult } from "../src/protocol/files.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
const savedHome = process.env.KOICHI_SKILLS_HOME;

afterEach(() => {
  if (savedHome === undefined) delete process.env.KOICHI_SKILLS_HOME;
  else process.env.KOICHI_SKILLS_HOME = savedHome;
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function human(): ConnectionContext {
  return {
    connectionId: "conn-human",
    channel: "pipe",
    client: { clientId: "person-1", name: "owner", kind: "human", scopes: ["read", "operate", "approve", "admin"], projects: [] },
    closed: false,
    bufferedBytes: () => 0,
    sendNotification: () => {},
    close: () => {},
  };
}

function makeEnv(): { stateDir: string; home: string; project: string } {
  const base = mkdtempSync(join(tmpdir(), "lane-t-cmds-"));
  roots.push(base);
  const stateDir = join(base, "state");
  const home = join(base, "home");
  const project = join(base, "project");
  for (const dir of [stateDir, home, project]) mkdirSync(dir, { recursive: true });
  process.env.KOICHI_SKILLS_HOME = home;
  return { stateDir, home, project };
}

function writeSkill(skillsDir: string, name: string, description: string, argHint?: string): void {
  const dir = join(skillsDir, name);
  mkdirSync(dir, { recursive: true });
  const lines = [`name: ${JSON.stringify(name)}`, `description: ${JSON.stringify(description)}`];
  if (argHint !== undefined) lines.push(`argument-hint: ${JSON.stringify(argHint)}`);
  writeFileSync(join(dir, "SKILL.md"), `---\n${lines.join("\n")}\n---\nbody\n`, "utf8");
}

async function commandsList(env: { stateDir: string; project: string }): Promise<unknown> {
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const dispatcher = createDispatcher({
    sessions,
    fanout: new Fanout({ db, sessions }),
    daemonVersion: "test",
    capabilities: [],
    db,
    stateDir: env.stateDir,
    catalog: defaultCatalog(),
  });
  try {
    return await dispatcher.handle("commands.list", { projectRoot: env.project }, human());
  } finally {
    await dispatcher.close();
    db.close();
  }
}

describe("commands.list argument hints and size budget", () => {
  test("scrubs and cuts each argument hint at 200 characters and keeps the command schema", async () => {
    const env = makeEnv();
    const fakeValue = ["Lq7", "Wm4", "Zx9", "Vb2", "Nc6", "Kp8", "Rt3", "Hy5"].join("");
    registerLoadedSecret(fakeValue);
    const plainHint = `${"a".repeat(200)}TAIL`;
    const homeSkills = join(env.home, ".agents", "skills");
    writeSkill(homeSkills, "long-hint", "Long hint", plainHint);
    writeSkill(homeSkills, "scrub-hint", "Scrub hint", `${"a".repeat(190)}${fakeValue} tail`);
    writeSkill(homeSkills, "short-hint", "Short hint", "<file>");

    const res = (await commandsList(env)) as { commands: Array<{ name: string; description: string; args?: string; source: string }> };
    expect(() => CommandsListResult.parse(res)).not.toThrow();
    const builtinNames = SLASH_COMMANDS.map((c) => c.name);
    expect(res.commands.slice(0, builtinNames.length).map((c) => c.name)).toEqual(builtinNames);
    expect(res.commands.slice(0, builtinNames.length).every((c) => c.source === "builtin")).toBe(true);

    const long = res.commands.find((c) => c.name === "/long-hint")!;
    expect(long.args).toBe(`${"a".repeat(200)}…`);
    expect(long.args?.length).toBe(201);

    const scrubbed = res.commands.find((c) => c.name === "/scrub-hint")!;
    expect(scrubbed.args?.length).toBe(201);
    expect(scrubbed.args?.endsWith("…")).toBe(true);
    expect(scrubbed.args).not.toContain(fakeValue);
    expect(JSON.stringify(res)).not.toContain(fakeValue.slice(0, 6));

    const short = res.commands.find((c) => c.name === "/short-hint")!;
    expect(short.args).toBe("<file>");
  });

  test("keeps the response under 1 MB by leaving out skill commands from the end and keeping built-ins", async () => {
    const env = makeEnv();
    const description = "描".repeat(1000);
    const argHint = "示".repeat(250);
    const fullNames: string[] = [];
    const perPlace = [200, 100];
    for (let place = 0; place < 2; place++) {
      const skillsDir = join(env.home, place === 0 ? ".agents" : ".claude", "skills");
      for (let i = 0; i < perPlace[place]!; i++) {
        const name = `${place === 0 ? "h" : "j"}-${String(i).padStart(3, "0")}`;
        fullNames.push(`/${name}`);
        writeSkill(skillsDir, name, description, argHint);
      }
    }

    const res = (await commandsList(env)) as { commands: Array<{ name: string; description: string; args?: string; source: string }> };
    expect(() => CommandsListResult.parse(res)).not.toThrow();
    const bytes = Buffer.byteLength(JSON.stringify(res), "utf8");
    expect(bytes).toBeLessThanOrEqual(1024 * 1024);

    const builtinNames = SLASH_COMMANDS.map((c) => c.name);
    expect(res.commands.slice(0, builtinNames.length).map((c) => c.name)).toEqual(builtinNames);
    expect(res.commands.slice(0, builtinNames.length).every((c) => c.source === "builtin")).toBe(true);

    const full = [...fullNames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(full).toHaveLength(300);
    const kept = res.commands.length - builtinNames.length;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(full.length);
    expect(res.commands.map((c) => c.name)).toEqual([...builtinNames, ...full.slice(0, kept)]);
    const included = res.commands.filter((c) => c.source === "skill");
    expect(included.every((c) => c.description === description && c.args?.length === 201)).toBe(true);
  }, 30000);
});

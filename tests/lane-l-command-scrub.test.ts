import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { openLog } from "../src/core/event-log.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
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

function writeSkill(base: string, name: string, description: string, argHint?: string): void {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  const lines = [`name: ${JSON.stringify(name)}`, `description: ${JSON.stringify(description)}`];
  if (argHint !== undefined) lines.push(`argument-hint: ${JSON.stringify(argHint)}`);
  writeFileSync(join(dir, "SKILL.md"), `---\n${lines.join("\n")}\n---\nbody\n`, "utf8");
}

describe("commands.list scrubs the skill description and argument hint", () => {
  test("a loaded secret never reaches the list, and text cut at 1000 chars does not leak its prefix", async () => {
    const fakeValue = ["Lq7", "Wm4", "Zx9", "Vb2", "Nc6", "Kp8", "Rt3", "Hy5"].join("");
    registerLoadedSecret(fakeValue);
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-l-scrub-")));
    roots.push(base);
    const stateDir = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    for (const dir of [stateDir, home, project]) mkdirSync(dir, { recursive: true });
    trustFolder(stateDir, project);
    process.env.KOICHI_SKILLS_HOME = home;
    writeSkill(home, "scrubbed-cmd", `Use ${fakeValue} now`, `--key=${fakeValue}`);
    writeSkill(home, "cut-cmd", `${"a".repeat(990)}${fakeValue} tail`);
    writeSkill(home, "plain-cmd", "Plain description", "<file>");

    const db = openLog(":memory:");
    const sessions = new SessionStore(db);
    const dispatcher = createDispatcher({
      sessions,
      fanout: new Fanout({ db, sessions }),
      daemonVersion: "test",
      capabilities: [],
      db,
      stateDir,
      catalog: defaultCatalog(),
    });
    try {
      const session = sessions.create({ projectRoot: project, mode: "build" });
      for (const params of [{ projectRoot: project }, { sessionId: session.sessionId }]) {
        const res = (await dispatcher.handle("commands.list", params, human())) as {
          commands: Array<{ name: string; description: string; args?: string; source: string }>;
        };
        expect(JSON.stringify(res)).not.toContain(fakeValue);
        const scrubbed = res.commands.find((c) => c.name === "/scrubbed-cmd")!;
        expect(scrubbed.description).toBe("Use [REDACTED:VALUE] now");
        expect(scrubbed.args).toBe("--key=[REDACTED:VALUE]");
        const cut = res.commands.find((c) => c.name === "/cut-cmd")!;
        expect(cut.description).not.toContain(fakeValue.slice(0, 4));
        expect(cut.description.endsWith("…")).toBe(true);
        const plain = res.commands.find((c) => c.name === "/plain-cmd")!;
        expect(plain.description).toBe("Plain description");
        expect(plain.args).toBe("<file>");
      }
    } finally {
      await dispatcher.close();
      db.close();
    }
  });
});

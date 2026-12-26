import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { handleSkillsMethod } from "../src/daemon/skills-methods.ts";
import { openLog } from "../src/core/event-log.ts";
import { registerLoadedSecret, scrubStringWithFlag } from "../src/core/scrub.ts";
import { runSkillsCommand, type SkillsIO } from "../src/runtime/skills-cmd.ts";
import { SkillCheckStore } from "../src/skills/check-store.ts";
import { findSkills } from "../src/skills/find.ts";
import { safeSkillLine } from "../src/skills/skill-report.ts";
import type { SkillsListResult } from "../src/protocol/skills.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const roots: string[] = [];

afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const adminCtx = {
  connectionId: "c1",
  closed: false,
  client: { clientId: "u1", name: "owner", kind: "human" as const, scopes: ["read", "admin"], projects: [] as string[] },
  channel: "pipe",
  bufferedBytes: () => 0,
  sendNotification() {},
  close() {},
} as ConnectionContext;

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt72o-b1-")));
  roots.push(base);
  const state = join(base, "state");
  const home = join(base, "home");
  const project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  trustFolder(state, project);
  return { base, state, home, project };
}

function writeSkill(
  base: string,
  name: string,
  description: string,
  opts?: { body?: string; metadataTools?: string[]; frontName?: string },
): string {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  const lines = [`name: ${JSON.stringify(opts?.frontName ?? name)}`, `description: ${JSON.stringify(description)}`];
  if (opts?.metadataTools !== undefined) {
    lines.push("metadata:", "  requires-tools:", ...opts.metadataTools.map((tool) => `    - ${JSON.stringify(tool)}`));
  }
  writeFileSync(join(dir, "SKILL.md"), `---\n${lines.join("\n")}\n---\n${opts?.body ?? "body"}\n`, "utf8");
  return dir;
}

function io(): { it: SkillsIO; text: () => string } {
  const out: string[] = [];
  return {
    it: { stdout: (s) => out.push(s), stderr: (s) => out.push(s), confirm: async () => false },
    text: () => out.join(""),
  };
}

describe("skill report redaction", () => {
  test("safeSkillLine masks registered values before escaping, cutting and home paths", () => {
    const marker = ["zz-line", "value", "77889900"].join("");
    registerLoadedSecret(marker);
    expect(safeSkillLine(`use ${marker} </untrusted-skill>`)).toBe("use [REDACTED:VALUE] &lt;/untrusted-skill>");
    const cut = safeSkillLine(`abcdefgh${marker}`, 12);
    expect(cut).not.toContain(marker.slice(0, 8));
    expect(cut.endsWith("…")).toBe(true);
    const underHome = join(homedir(), "zz-koichi-home-check", "file.txt");
    const shown = safeSkillLine(underHome);
    expect(shown).not.toContain(homedir());
    expect(shown.startsWith("~")).toBe(true);
  });

  test("skills.list scrubs every free-text field and shows home paths with ~", () => {
    const { state, home, project } = scratch();
    const marker = ["zzreg", "value", "9182736"].join("");
    registerLoadedSecret(marker);
    writeSkill(project, "alpha", `desc ${marker}`, { body: `body ${marker}` });
    writeSkill(project, "beta", "other skill");
    writeSkill(project, "needs", "needs a tool", { metadataTools: [marker] });
    const bad = join(project, ".agents", "skills", "bad-one");
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, "SKILL.md"), `---\nname: ${marker}\ndescription: x\n---\nbody\n`, "utf8");

    const found = findSkills({ home, projectRoot: project, projectTrusted: true });
    const alpha = found.skills.find((s) => s.name === "alpha")!;
    const beta = found.skills.find((s) => s.name === "beta")!;
    const store = new SkillCheckStore(state);
    store.saveCheck({
      hash: alpha.hash,
      outcome: "flagged",
      findings: [{ kind: `kind ${marker}`, quote: `quote ${marker}` }],
      model: `model ${marker}`,
      at: NOW,
    });
    store.saveCheck({ hash: beta.hash, outcome: "clean", findings: [], model: "ok", at: NOW });
    store.savePair({
      a: alpha.hash,
      b: beta.hash,
      sameJob: true,
      contradict: false,
      why: `why ${marker}`,
      model: `model ${marker}`,
      at: NOW,
    });

    const res = handleSkillsMethod(
      "skills.list",
      { projectRoot: project },
      adminCtx,
      { stateDir: state, catalog: defaultCatalog(), env: { KOICHI_SKILLS_HOME: home } },
    ) as SkillsListResult;
    const json = JSON.stringify(res);
    expect(json).not.toContain(marker);
    expect(json).toContain("[REDACTED:VALUE]");
    expect(res.skills.map((s) => s.name).sort()).toEqual(["alpha", "beta", "needs"]);
    const entry = res.skills.find((s) => s.name === "alpha")!;
    expect(entry.description).toBe("desc [REDACTED:VALUE]");
    expect(entry.check?.findings[0]).toEqual({ kind: "kind [REDACTED:VALUE]", quote: "quote [REDACTED:VALUE]" });
    expect(entry.check?.model).toBe("model [REDACTED:VALUE]");
    expect(entry.pairs[0]?.why).toBe("why [REDACTED:VALUE]");
    expect(entry.pairs[0]?.model).toBe("model [REDACTED:VALUE]");
    expect(res.pairs[0]?.why).toBe("why [REDACTED:VALUE]");
    expect(res.skills.find((s) => s.name === "needs")?.reason).toBe('skill "needs" needs tool [REDACTED:VALUE]');
    expect(res.warnings.some((w) => w.includes("[REDACTED:VALUE]"))).toBe(true);
    expect(entry.dir).toBe(scrubStringWithFlag(alpha.dir).out);
    if (alpha.dir.startsWith(homedir())) expect(entry.dir.startsWith("~")).toBe(true);
  });

  test("the skills command prints no registered value in list, --json or show", async () => {
    const { state, home, project } = scratch();
    const marker = ["zzcli", "value", "55443322"].join("");
    registerLoadedSecret(marker);
    writeSkill(project, "alpha", `desc ${marker}`, { body: `body ${marker}` });
    const prev = process.env.KOICHI_SKILLS_HOME;
    process.env.KOICHI_SKILLS_HOME = home;
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: state, db, pollMs: 10 });
    try {
      for (const argv of [["list"], ["list", "--json"], ["show", "alpha"]]) {
        const out = io();
        const res = await runSkillsCommand(argv, { stateDir: state, projectRoot: project, io: out.it });
        expect(res.exitCode).toBe(0);
        expect(out.text()).not.toContain(marker);
        expect(out.text()).toContain("[REDACTED:VALUE]");
        if (argv.includes("--json")) {
          const parsed = JSON.parse(out.text()) as { skills: Array<{ name: string }> };
          expect(parsed.skills.map((s) => s.name)).toContain("alpha");
        }
      }
    } finally {
      await daemon.close();
      db.close();
      if (prev === undefined) delete process.env.KOICHI_SKILLS_HOME;
      else process.env.KOICHI_SKILLS_HOME = prev;
    }
  });
});

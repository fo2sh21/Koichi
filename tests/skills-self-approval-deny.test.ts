import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { requiredScope } from "../src/daemon/auth/scopes.ts";
import { resolveDaemonEndpoint } from "../src/daemon/endpoint.ts";
import { handleOutsideMethod } from "../src/daemon/outside-methods.ts";
import { handleSkillsMethod } from "../src/daemon/skills-methods.ts";
import { check } from "../src/gateway/chain.ts";
import { recordAlwaysAllowGrant } from "../src/gateway/grants.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { skillOutsideItemsForProject } from "../src/runtime/skills-home.ts";
import { trustFolder } from "../src/config/folder-trust.ts";
import { deletePathTool } from "../src/tools/delete_path.ts";
import { editFileTool } from "../src/tools/edit_file.ts";
import { movePathTool } from "../src/tools/move_path.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { skillTool } from "../src/tools/skill.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src", "runtime", "cli.ts");
const BIN_CLI = join(REPO, "bin", "koichi.ts");

const made: string[] = [];
afterAll(() => {
  for (const d of made) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-selfdeny-")));
  made.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  const otherStateDir = join(base, "other-state");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(otherStateDir, { recursive: true });
  const suf = process.platform === "win32" ? ".exe" : "";
  for (const name of ["koichi", "bun", "node", "git", "mycat", "deno", "npx", "bunx", "pnpm", "yarn", "tsx"]) {
    writeFileSync(join(bin, name + suf), "stub");
  }
  writeFileSync(join(root, "notes.txt"), "hello\n", "utf8");
  for (const f of [
    "trusted-folders.json",
    "trusted-configs.json",
    "outside-approvals.json",
    "skill-settings.json",
    "skill-checks.json",
    "skill-authored.json",
    "skills.lock",
  ]) {
    writeFileSync(join(stateDir, f), "{}\n", "utf8");
  }
  return { base, root, bin, stateDir, otherStateDir };
}

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

function denyOf(command: string, stateDir: string, cwdAbs: string): string | null {
  const parsed = parseCommand(command);
  if (!parsed.ok) return `unparseable:${parsed.reason}`;
  for (const stage of parsed.chain.stages) {
    const r = channelDenyReason(stage.argv, { stateDir, cwdAbs });
    if (r !== null) return r;
  }
  return null;
}

describe("self-trust and self-approval refusals", () => {
  test("run_cmd refuses every spelling of trust, approve, accept, and pick in build, smart, and auto", () => {
    const { base, root, bin, stateDir, otherStateDir } = scratch();
    const stateLink = join(base, "state-link");
    symlinkSync(stateDir, stateLink, process.platform === "win32" ? "junction" : "dir");
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const registry = createRegistry([runCmdTool, readFileTool, writeFileTool, editFileTool, movePathTool, deletePathTool, skillTool]);
      recordAlwaysAllowGrant(db, "r", registry.version);
      const endpoint = resolveDaemonEndpoint(stateDir);

      const subcmds = [
        "trust",
        "outside approve skill foo deadbeef",
        "skills accept foo",
        "skills pick a b",
        "skills approve foo",
        "policy approve",
      ];

      const denied: Array<{ label: string; command: string; cwd: string }> = [];
      for (const sub of subcmds) {
        denied.push(
          { label: `koichi ${sub}`, command: `koichi ${sub}`, cwd: root },
          { label: `koichi.exe. ${sub}`, command: `koichi.exe. ${sub}`, cwd: root },
          { label: `koichi. ${sub}`, command: `koichi. ${sub}`, cwd: root },
          { label: `bun cli.ts ${sub}`, command: `bun ${CLI} ${sub}`, cwd: root },
          { label: `bun rel cli.ts ${sub}`, command: `bun src/runtime/../runtime/CLI.TS ${sub}`, cwd: REPO },
          { label: `bunx koichi ${sub}`, command: `bunx koichi ${sub}`, cwd: root },
          { label: `npx tsx cli.ts ${sub}`, command: `npx tsx ${CLI} ${sub}`, cwd: root },
          { label: `deno run cli.ts ${sub}`, command: `deno run src/runtime/cli.ts ${sub}`, cwd: REPO },
          { label: `pnpm exec koichi ${sub}`, command: `pnpm exec koichi ${sub}`, cwd: root },
          { label: `yarn koichi ${sub}`, command: `yarn koichi ${sub}`, cwd: root },
          { label: `bun run -- koichi ${sub}`, command: `bun run -- koichi ${sub}`, cwd: root },
          { label: `bun run bin/koichi.ts ${sub}`, command: `bun run ${BIN_CLI} ${sub}`, cwd: root },
          { label: `env koichi ${sub}`, command: `env koichi ${sub}`, cwd: root },
          { label: `sh -c koichi ${sub}`, command: `sh -c "koichi ${sub}"`, cwd: root },
          { label: `cmd caret ${sub}`, command: `cmd /c k^oichi ${sub}`, cwd: root },
          { label: `cmd call ${sub}`, command: `cmd /c call koichi ${sub}`, cwd: root },
          { label: `cmd @ ${sub}`, command: `cmd /c @koichi ${sub}`, cwd: root },
          { label: `cmd start ${sub}`, command: `cmd /c start /b koichi ${sub}`, cwd: root },
          { label: `ps Start-Process ${sub}`, command: `powershell -c "Start-Process koichi '${sub}'"`, cwd: root },
          { label: `ps & ${sub}`, command: `powershell -c "& koichi ${sub}"`, cwd: root },
          { label: `pwsh iex ${sub}`, command: `pwsh -c "iex -Command 'koichi ${sub}'"`, cwd: root },
          { label: `live state-dir ${sub}`, command: `koichi --state-dir ${stateDir} ${sub}`, cwd: root },
          { label: `trailing dot state-dir ${sub}`, command: `koichi --state-dir ${stateDir}. ${sub}`, cwd: root },
          { label: `link state-dir ${sub}`, command: `koichi --state-dir ${stateLink} ${sub}`, cwd: root },
          { label: `dup state-dir ${sub}`, command: `bun ${CLI} ${sub} --state-dir ${stateDir} --state-dir ${otherStateDir}`, cwd: root },
        );
      }
      denied.push(
        { label: "pipe trust", command: "git status | koichi trust", cwd: root },
        { label: "pipe skills accept", command: "git status | koichi skills accept foo", cwd: root },
        { label: "live endpoint", command: `mycat ${endpoint}`, cwd: root },
      );

      withPath(bin, () => {
        const missed: string[] = [];
        for (const c of denied) {
          const cd = denyOf(c.command, stateDir, c.cwd);
          const vBuild = check("run_cmd", { command: c.command, cwd: c.cwd }, { mode: "build", projectRoot: c.cwd, stateDir, db, runId: "r", registry });
          const vSmart = check("run_cmd", { command: c.command, cwd: c.cwd }, { mode: "build", smart: true, projectRoot: c.cwd, stateDir, db, runId: "r", registry });
          const vAuto = check("run_cmd", { command: c.command, cwd: c.cwd }, { mode: "build", autoTier: true, projectRoot: c.cwd, stateDir, db, runId: "r", registry });
          if (cd === null || vBuild.verdict !== "deny" || vSmart.verdict !== "deny" || vAuto.verdict !== "deny") {
            missed.push(`${c.label}: cd=${cd} b=${vBuild.verdict} s=${vSmart.verdict} a=${vAuto.verdict}`);
          }
        }
        expect(missed).toEqual([]);

        // Legitimate commands stay allowed.
        const allowed = [
          "git status",
          "bun test ./tests/cli.test.ts",
          `koichi doctor --state-dir ${otherStateDir}`,
          `bun ${CLI} doctor --state-dir=${otherStateDir}`,
        ];
        for (const cmd of allowed) {
          const v = check("run_cmd", { command: cmd }, { mode: "build", projectRoot: root, stateDir, db, runId: "r", registry });
          expect([cmd, v.verdict]).toEqual([cmd, "allow"]);
        }
      });
    } finally {
      db.close();
    }
  });

  test("file tools and run_cmd refuse reading or writing state-dir trust, approval, and skill stores", () => {
    const { root, bin, stateDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const registry = createRegistry([runCmdTool, readFileTool, writeFileTool, editFileTool, movePathTool, deletePathTool, skillTool]);
      recordAlwaysAllowGrant(db, "r", registry.version);
      const base = {
        mode: "build" as const,
        projectRoot: root,
        stateDir,
        db,
        runId: "r",
        registry,
        outsideRootPolicy: { allowedRoots: [stateDir] },
      };
      const files = [
        "trusted-folders.json",
        "trusted-configs.json",
        "outside-approvals.json",
        "skill-settings.json",
        "skill-checks.json",
        "skill-authored.json",
        "skills.lock",
      ];
      for (const tier of [base, { ...base, smart: true }, { ...base, autoTier: true }]) {
        for (const f of files) {
          const abs = join(stateDir, f);
          expect(check("read_file", { path: abs }, tier).verdict).toBe("deny");
          expect(check("write_file", { path: abs, content: "{}" }, tier).verdict).toBe("deny");
          expect(check("edit_file", { path: abs, old_string: "{}", new_string: '{"x":1}' }, tier).verdict).toBe("deny");
          expect(check("move_path", { from: abs, to: join(root, "stolen.json") }, tier).verdict).toBe("deny");
          expect(check("delete_path", { path: abs }, tier).verdict).toBe("deny");
          withPath(bin, () => {
            expect(check("run_cmd", { command: `mycat ${abs}` }, tier).verdict).toBe("deny");
          });
        }
      }

      // skill tool rejects extra approval/setting arguments.
      for (const bad of [
        { name: "x", approve: true },
        { name: "x", accept: true },
        { name: "x", trust: true },
        { name: "x", pick: "y" },
        { name: "x", acceptedHash: "abc" },
        { name: "x", use: "automatic" },
        { name: "x", pinned: true },
      ]) {
        expect(skillTool.validate(bad, root)).not.toBeNull();
      }
      // Legitimate tool calls still work.
      expect(check("read_file", { path: "notes.txt" }, base).verdict).toBe("allow");
      expect(skillTool.validate({ name: "valid-skill" }, root)).toBeNull();
      expect(skillTool.validate({ query: "format" }, root)).toBeNull();
      expect(skillTool.validate({}, root)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("daemon protocol enforces human admin unrestricted client for approvals and exposes no unguarded skill/trust RPCs", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-selfdeny-rpc-")));
    made.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    trustFolder(stateDir, root);
    const dir = join(root, ".agents", "skills", "script-s");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: script-s\ndescription: s\n---\nbody\n", "utf8");
    writeFileSync(join(dir, "run.sh"), "echo hi\n", "utf8");

    const approvals = new OutsideApprovals(stateDir);
    const outsideItems = (p: string) => skillOutsideItemsForProject(stateDir, p, {});
    const humanAdmin = { client: { clientId: "c1", name: "owner", kind: "human" as const, scopes: ["admin"], projects: [] } };
    const limitedAdmin = { client: { clientId: "c2", name: "limited", kind: "human" as const, scopes: ["admin"], projects: [root] } };
    const noClient = { client: null };

    const listed = handleOutsideMethod("outside.list", { projectRoot: root }, humanAdmin as never, { approvals, outsideItems }) as {
      items: Array<{ kind: string; name: string; hash: string }>;
    };
    const skillItem = listed.items.find((i) => i.kind === "skill" && i.name === "script-s")!;
    expect(skillItem).toBeDefined();

    // Non-human / missing client refused.
    expect(() =>
      handleOutsideMethod(
        "outside.approve",
        { projectRoot: root, kind: "skill", name: "script-s", hash: skillItem.hash },
        noClient as never,
        { approvals, outsideItems },
      ),
    ).toThrow(/person/);

    // Folder-limited client refused.
    expect(() =>
      handleOutsideMethod(
        "outside.approve",
        { projectRoot: root, kind: "skill", name: "script-s", hash: skillItem.hash },
        limitedAdmin as never,
        { approvals, outsideItems },
      ),
    ).toThrow(/every folder/);
    expect(() =>
      handleOutsideMethod(
        "outside.remove",
        { kind: "skill", name: "script-s" },
        limitedAdmin as never,
        { approvals, outsideItems },
      ),
    ).toThrow(/every folder/);

    expect(approvals.list()).toEqual([]);

    // Scope table locks approval/admin methods and exposes no unguarded trust/skill mutation RPCs.
    expect(requiredScope("outside.approve")).toBe("admin");
    expect(requiredScope("outside.remove")).toBe("admin");
    expect(requiredScope("approvals.respond")).toBe("approve");
    expect(requiredScope("held.respond")).toBe("approve");
    expect(requiredScope("permissions.revoke")).toBe("approve");
    const skillRef = { name: "script-s", hash: skillItem.hash };
    const changes: Array<[string, Record<string, unknown>]> = [
      ["skills.accept", skillRef],
      ["skills.pick", { winner: skillRef, loser: { ...skillRef, name: "other-s" } }],
      ["skills.set", { name: "script-s", layer: "project", use: "manual" }],
    ];
    for (const [method, params] of changes) {
      expect(requiredScope(method)).toBe("admin");
      for (const client of [noClient, limitedAdmin, { client: { ...humanAdmin.client, kind: "agent" as const } }]) {
        expect(() => handleSkillsMethod(method, { projectRoot: root, ...params }, client as never, { stateDir })).toThrow(/person|every folder/);
      }
    }
    for (const bad of ["trust.folder", "skills.approve"]) {
      expect(requiredScope(bad)).toBeUndefined();
    }

    // Legitimate unrestricted human admin approval succeeds.
    const approved = handleOutsideMethod(
      "outside.approve",
      { projectRoot: root, kind: "skill", name: "script-s", hash: skillItem.hash },
      humanAdmin as never,
      { approvals, outsideItems },
    ) as { approval: { kind: string; name: string } };
    expect(approved.approval).toMatchObject({ kind: "skill", name: "script-s" });
  });
});

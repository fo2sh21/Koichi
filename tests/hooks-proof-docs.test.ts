import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { trustFolder } from "../src/config/folder-trust.ts";
import { readHookConfig } from "../src/config/hooks.ts";
import { openLog } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { waitSessionNotifies } from "../src/daemon/sessions/hook-turns.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Scope } from "../src/protocol/common.ts";
import { openEngineHooksForProject, hookOutsideItemsForProject } from "../src/runtime/hooks-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { scripted } from "./scripted-provider.ts";

const INFO = { name: "test", version: "0", kind: "human" } as const;
const humanAdmin = {
  clientId: "h1",
  name: "owner",
  kind: "human" as const,
  scopes: ["admin"] as Scope[],
  projects: [] as string[],
};
const dirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-docs-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const hooksDir = join(base, "hooks");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(hooksDir, { recursive: true });
  trustFolder(stateDir, projectRoot);
  return { base, stateDir, projectRoot, hooksDir };
}

function readExamples(): Record<string, { script: string; config: { hooks: Record<string, { script?: string; args?: string[] }> } }> {
  const doc = readFileSync(join(import.meta.dir, "..", "docs", "hooks.md"), "utf8").replace(/\r\n/g, "\n");
  const start = doc.indexOf("\n## Examples\n");
  if (start < 0) throw new Error("docs/hooks.md has no Examples section");
  const after = doc.indexOf("\n## ", start + 1);
  const section = doc.slice(start, after < 0 ? undefined : after);
  const out: Record<string, { script: string; config: { hooks: Record<string, { script?: string; args?: string[] }> } }> = {};
  for (const part of section.split(/\n### /).slice(1)) {
    const title = part.split(/\r?\n/, 1)[0]!.trim().toLowerCase();
    const job = title === "auto-approve" ? "auto-approve" : title;
    const js = /```js\r?\n([\s\S]*?)```/.exec(part);
    const json = /```json\r?\n([\s\S]*?)```/.exec(part);
    if (!js || !json) throw new Error(`example ${title} needs a js block and a json config block`);
    out[job] = { script: js[1]!, config: JSON.parse(json[1]!) };
  }
  return out;
}

function installExample(
  dirs: { stateDir: string; projectRoot: string; hooksDir: string },
  name: string,
  example: { script: string; config: { hooks: Record<string, { script?: string; args?: string[] }> } },
  where: "user" | "project" = "user",
) {
  const cfg = JSON.parse(JSON.stringify(example.config)) as { hooks: Record<string, { script?: string; args?: string[] }> };
  const hookName = Object.keys(cfg.hooks)[0]!;
  const def = cfg.hooks[hookName]!;
  const target = join(dirs.hooksDir, `${name}.js`);
  writeFileSync(target, example.script, "utf8");
  if (def.args) def.args = def.args.map((arg) => arg.replace("/path/to/hooks", dirs.hooksDir.replaceAll("\\", "/")));
  if (def.script) def.script = def.script.replace("/path/to/hooks", dirs.hooksDir.replaceAll("\\", "/"));
  const cfgPath = where === "user" ? userConfigPathForState(dirs.stateDir) : join(dirs.projectRoot, ".koichi", "config.json");
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  const parsed = readHookConfig({ projectRoot: dirs.projectRoot, stateDir: dirs.stateDir })!;
  const hook = parsed.hooks.find((h) => h.item.name === hookName)!;
  new OutsideApprovals(dirs.stateDir).approve(hook.item, inspectItem(hook.item, { projectRoot: dirs.projectRoot }), humanAdmin);
  return { hookName, cfgPath };
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 6_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = fn();
    if (val) return val;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("docs/hooks.md examples", () => {
  test("the notify example writes the settled event", async () => {
    const dirs = makeDirs();
    const examples = readExamples();
    const notify = examples["notify"]!;
    const { hookName } = installExample(dirs, hookNameOf(notify), notify);
    const db = openLog(":memory:");
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir: dirs.stateDir,
      db,
      pollMs: 10,
      providerFactory: () => scripted([{ finalAnswer: "done", stopReason: "completed" }]),
      outsideItems: (root) => hookOutsideItemsForProject(dirs.stateDir, root),
    });
    const client = await connectLocal({ stateDir: dirs.stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: dirs.projectRoot,
        mode: "build",
      });
      await client.request("prompt", { sessionId: session.sessionId, text: "hello" });
      await waitFor(() => {
        const rec = daemon.sessions.get(session.sessionId);
        return rec && rec.turn === null && rec.runIds.length === 1;
      });
      await waitSessionNotifies(daemon.sessions.get(session.sessionId)!);
      const log = join(dirs.stateDir, "outside", `hook-${hookName}`, "events.log");
      expect(existsSync(log)).toBe(true);
      const lines = readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines).toHaveLength(1);
      expect(lines[0]!.event).toBe("settled");
      expect(lines[0]!.project).toBe(dirs.projectRoot);
    } finally {
      await client.close();
      await daemon.close();
      db.close();
    }
  });

  test("the bodyguard example refuses a secret write and allows a normal one", async () => {
    const dirs = makeDirs();
    const example = readExamples()["bodyguard"]!;
    installExample(dirs, "no-secret-writes", example);
    const hooks = openEngineHooksForProject({ stateDir: dirs.stateDir, projectRoot: dirs.projectRoot });
    const db = openLog(":memory:");
    try {
      const provider = scripted([
        { proposals: [{ tool: "write_file", args: { path: "notes/secret-plan.txt", content: "no" } }] },
        { proposals: [{ tool: "write_file", args: { path: "notes/plan.md", content: "hello" } }] },
        { finalAnswer: "done", stopReason: "completed" },
      ]);
      const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
        mode: "build",
        alwaysAllow: true,
        projectRoot: dirs.projectRoot,
        stateDir: dirs.stateDir,
        registry: defaultRegistry(),
        provider,
        model: "stub",
        ...(hooks ? { hooks } : {}),
      });
      expect(out.status).toBe("succeeded");
      expect(existsSync(join(dirs.projectRoot, "notes", "secret-plan.txt"))).toBe(false);
      expect(readFileSync(join(dirs.projectRoot, "notes", "plan.md"), "utf8")).toBe("hello");
      expect(out.events.filter((e) => e.kind === "tool.denied" && JSON.parse(e.payload).refusedBy === "hook")).toHaveLength(1);
    } finally {
      db.close();
      await hooks?.launcher.close();
    }
  });

  test("the janitor example trims trailing spaces after an edit", async () => {
    const dirs = makeDirs();
    const example = readExamples()["janitor"]!;
    installExample(dirs, "trim-spaces", example);
    const hooks = openEngineHooksForProject({ stateDir: dirs.stateDir, projectRoot: dirs.projectRoot });
    const db = openLog(":memory:");
    try {
      const provider = scripted([
        { proposals: [{ tool: "write_file", args: { path: "notes/todo.txt", content: "hello   \nworld\t\n" } }] },
        { finalAnswer: "done", stopReason: "completed" },
      ]);
      const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
        mode: "build",
        alwaysAllow: true,
        projectRoot: dirs.projectRoot,
        stateDir: dirs.stateDir,
        registry: defaultRegistry(),
        provider,
        model: "stub",
        ...(hooks ? { hooks } : {}),
      });
      expect(out.status).toBe("succeeded");
      expect(readFileSync(join(dirs.projectRoot, "notes", "todo.txt"), "utf8")).toBe("hello\nworld\n");
      expect(out.events.filter((e) => e.kind === "hook.changed")).toHaveLength(1);
    } finally {
      db.close();
      await hooks?.launcher.close();
    }
  });

  test("the auto-approve example answers a Markdown write", async () => {
    const dirs = makeDirs();
    const example = readExamples()["auto-approve"]!;
    installExample(dirs, "ok-markdown", example);
    const hooks = openEngineHooksForProject({ stateDir: dirs.stateDir, projectRoot: dirs.projectRoot });
    const db = openLog(":memory:");
    try {
      const provider = scripted([
        { proposals: [{ tool: "write_file", args: { path: "notes/plan.md", content: "hello" } }] },
        { finalAnswer: "done", stopReason: "completed" },
      ]);
      const out = await runGraph(db, "r1", buildReActGraph({ id: "t", tier: "direct", prompt: "go", verify: { verifierKind: "effects_hash" } }), {
        mode: "build",
        attended: true,
        permissions: effectivePermissions({ permissions: { build: { writeProject: "ask" } } }, undefined),
        projectRoot: dirs.projectRoot,
        stateDir: dirs.stateDir,
        registry: defaultRegistry(),
        provider,
        model: "stub",
        ...(hooks ? { hooks } : {}),
      });
      expect(out.status).toBe("succeeded");
      expect(readFileSync(join(dirs.projectRoot, "notes", "plan.md"), "utf8")).toBe("hello");
      const answered = out.events.filter((e) => e.kind === "hook.answered");
      expect(answered).toHaveLength(1);
      expect(JSON.parse(answered[0]!.payload).hook).toBe("ok-markdown");
    } finally {
      db.close();
      await hooks?.launcher.close();
    }
  });
});

function hookNameOf(example: { config: { hooks: Record<string, unknown> } }): string {
  return Object.keys(example.config.hooks)[0]!;
}

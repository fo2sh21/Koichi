import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { readHookConfig } from "../src/config/hooks.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Scope } from "../src/protocol/common.ts";
import { runCli } from "../src/runtime/cli.ts";

const humanAdmin = { clientId: "h1", name: "owner", kind: "human" as const, scopes: ["admin"] as Scope[], projects: [] as string[] };
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("a CLI graph run warns that an approved settled janitor was skipped and changes no file", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-f7-graphrun-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  trustFolder(stateDir, projectRoot);
  const log = join(base, "hook.log");
  const marker = join(projectRoot, "settled-ran.txt");
  const script = join(base, "jan.js");
  writeFileSync(
    script,
    `const fs = require("node:fs");
const path = require("node:path");
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  const ev = JSON.parse(raw);
  fs.appendFileSync(${JSON.stringify(log)}, ev.event + "\\n");
  if (ev.event === "settled") fs.writeFileSync(path.join(ev.project, "settled-ran.txt"), "1");
});
`,
    "utf8",
  );
  const cfgPath = userConfigPathForState(stateDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(
    cfgPath,
    JSON.stringify({ hooks: { fmt: { job: "janitor", command: process.execPath, args: [script], on: ["edit", "settled"], timeoutSeconds: 5 } } }),
    "utf8",
  );
  const approvals = new OutsideApprovals(stateDir);
  const cfg = readHookConfig({ projectRoot, stateDir })!;
  for (const h of cfg.hooks) approvals.approve(h.item, inspectItem(h.item, { projectRoot }), humanAdmin);

  const manifestPath = join(base, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(buildDirectGraph({ id: "settle-graph", tool: "write_file", args: { path: "a.txt", content: "hello\n" } })), "utf8");
  const errors: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  });
  try {
    const res = await runCli([
      "run",
      manifestPath,
      "--run-id",
      "graph-settle-1",
      "--always-allow",
      "--db",
      join(base, "runs.db"),
      "--state-dir",
      stateDir,
      "--project-root",
      projectRoot,
    ]);
    expect(res.exitCode).toBe(0);
  } finally {
    spy.mockRestore();
  }
  const events = existsSync(log) ? readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean) : [];
  expect(events).not.toContain("settled");
  expect(existsSync(marker)).toBe(false);
  const warnings = errors.filter((line) => line.includes("fmt"));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("settled");
}, 20_000);

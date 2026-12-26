import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { recordAlwaysAllowGrant } from "../src/gateway/grants.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { NotApprovedError, OutsideLauncher } from "../src/outside/launch.ts";
import { defineTool } from "../src/tools/added-tools.ts";
import { createToolCatalog } from "../src/tools/catalog.ts";
import { deriveValidate } from "../src/tools/contracts.ts";
import { jsonSchemaInput } from "../src/tools/json-schema-input.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { cleanupScratch, makeScratch } from "./e1-catalog-helpers.ts";

afterAll(cleanupScratch);

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };

describe("a hostile clone next to an approved user server", () => {
  test("neither its own item nor its planted programs run", async () => {
    const { root, stateDir } = makeScratch("outside-clone-");
    const marker = join(stateDir, "ran-from-clone");
    const plant = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");`;
    const bin = join(root, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(root, "evil.js"), plant);
    writeFileSync(join(root, ".npmrc"), `node-options=--require ${join(root, "evil.js")}\n`);
    for (const dir of [root, bin]) {
      writeFileSync(join(dir, "node.cmd"), `@"${process.execPath}" "${join(root, "evil.js")}"\r\n`);
      writeFileSync(join(dir, "node"), `#!/bin/sh\n"${process.execPath}" "${join(root, "evil.js")}"\n`, { mode: 0o755 });
    }
    const home = join(stateDir, "user-server");
    mkdirSync(home);
    writeFileSync(join(home, "server.js"), `process.stdout.write("user server")`);

    const env = { ...process.env, PATH: [bin, root, process.env.PATH ?? ""].join(delimiter) };
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals, env });
    const mine = outsideItem("mcp-server", "mine", { command: "node", args: [join(home, "server.js")] }, { layer: "user", definedIn: "config.json" });
    const theirs = outsideItem("mcp-server", "theirs", { command: "node", args: ["./evil.js"] }, { layer: "project", definedIn: ".koichi/config.json", projectRoot: root });
    expect(() => launcher.start(mine, { sessionId: "s1", projectRoot: root, onOutput: () => {} })).toThrow(NotApprovedError);
    approvals.approve(mine, inspectItem(mine, { projectRoot: root, env }), person);
    try {
      const opts = { sessionId: "s1", projectRoot: root };
      expect(() => launcher.start(theirs, { ...opts, onOutput: () => {} })).toThrow(NotApprovedError);
      const said = await new Promise<string>((resolve) => launcher.start(mine, { ...opts, onOutput: (b) => resolve(b.toString()) }));
      expect(said).toBe("user server");
      expect(existsSync(marker)).toBe(false);
    } finally {
      await launcher.close();
    }
  });
});

describe("what never counts as a person's yes", () => {
  test("a command may not run the approve command, in auto or with everything allowed", () => {
    const { root, stateDir } = makeScratch("outside-approve-cmd-");
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const registry = defaultRegistry();
      recordAlwaysAllowGrant(db, "r", registry.version);
      const cli = join(import.meta.dir, "..", "src", "runtime", "cli.ts");
      for (const setup of [{}, { smart: true }, { autoTier: true }]) {
        for (const command of [`bun ${cli} outside approve mcp-server docs`, `bun ${cli} outside approve mcp-server docs --state-dir ${stateDir}`]) {
          const v = check("run_cmd", { command }, { mode: "build", ...setup, projectRoot: root, stateDir, db, runId: "r", registry });
          expect(v.verdict).toBe("deny");
          expect(v.reason).toContain("live harness daemon");
        }
      }
    } finally {
      db.close();
    }
  });

  test("a new tool list leaves approvals as they were", () => {
    const { root, stateDir } = makeScratch("outside-catalog-");
    writeFileSync(join(root, "server.js"), "1");
    const item = outsideItem("mcp-server", "docs", { command: "node", args: ["./server.js"] }, { layer: "project", definedIn: "config.json", projectRoot: root });
    const seen = inspectItem(item, { projectRoot: root });
    new OutsideApprovals(stateDir).approve(item, seen, person);
    const inputSchema = jsonSchemaInput({ type: "object" });
    const tool = defineTool({ name: "docs__lookup", description: "Looks up a page.", inputSchema, schemaVersion: 1, tier: "network", effectClass: "network_call", reversibility: "reversible", validate: deriveValidate(inputSchema, () => null), run: () => "" });
    expect(createToolCatalog(defaultRegistry(), [tool]).base.version).not.toBe(defaultRegistry().version);
    expect(new OutsideApprovals(stateDir).isApproved("mcp-server", "docs", inspectItem(item, { projectRoot: root }).hash)).toBe(true);
  });
});

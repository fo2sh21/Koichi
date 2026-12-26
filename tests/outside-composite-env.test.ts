import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containsLoadedSecret } from "../src/core/scrub.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-composite-env-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("a value referenced inside a longer env value is registered on its own too", async () => {
  const project = join(base, "project");
  const stateDir = join(base, "state");
  mkdirSync(project);
  mkdirSync(stateDir);
  writeFileSync(join(project, "srv.js"), `setTimeout(() => {}, 5000);\n`);

  const rawCred = ["fake", "composite", "cred", "4242"].join("-");
  const item = outsideItem(
    "mcp-server",
    "auth",
    { command: "node", args: ["./srv.js"], env: { AUTH: "Bearer ${MY_CRED}" } },
    { layer: "project", definedIn: ".koichi/config.json", projectRoot: project },
  );
  const approvals = new OutsideApprovals(stateDir);
  approvals.approve(item, inspectItem(item, { projectRoot: project }), person);

  const launcher = new OutsideLauncher({ stateDir, approvals, env: { ...process.env, MY_CRED: rawCred } });
  try {
    const proc = launcher.start(item, { sessionId: "s1", projectRoot: project, onOutput: () => {} });
    await proc.stop("done");
    expect(containsLoadedSecret(rawCred)).toBe(true);
  } finally {
    await launcher.close();
  }
});

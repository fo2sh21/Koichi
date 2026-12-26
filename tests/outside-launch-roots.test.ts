import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-launch-roots-")));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function dir(name: string): string {
  const path = join(base, name);
  mkdirSync(path, { recursive: true });
  return path;
}

function linkDir(target: string, name: string): string {
  const path = join(base, name);
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
  return path;
}

test("refusing a state folder inside the project creates nothing", async () => {
  const project = dir("inner/project");
  const state = join(project, "state");
  mkdirSync(state);
  writeFileSync(join(project, "srv.js"), "process.exit(0);\n");
  const item = outsideItem("mcp-server", "inner", { command: "node", args: ["./srv.js"] }, { layer: "project", definedIn: ".koichi/config.json", projectRoot: project });
  const approvals = new OutsideApprovals(state);
  approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
  const launcher = new OutsideLauncher({ stateDir: state, approvals });
  try {
    expect(() => launcher.start(item, { sessionId: "s1", projectRoot: project, onOutput: () => {} })).toThrow("inside the project");
  } finally {
    await launcher.close();
  }
  expect(existsSync(join(state, "outside"))).toBe(false);
});

test("the item's project folder is protected even when start names another project", async () => {
  const project = dir("mismatch/project");
  const other = dir("mismatch/other");
  const state = join(project, "inner-state");
  mkdirSync(state);
  writeFileSync(join(project, "srv.js"), "process.exit(0);\n");
  const item = outsideItem("mcp-server", "srv", { command: "node", args: ["./srv.js"] }, { layer: "project", definedIn: ".koichi/config.json", projectRoot: project });
  const approvals = new OutsideApprovals(state);
  approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
  const launcher = new OutsideLauncher({ stateDir: state, approvals });
  try {
    expect(() => launcher.start(item, { sessionId: "s1", projectRoot: other, onOutput: () => {} })).toThrow("inside the project");
  } finally {
    await launcher.close();
  }
  expect(existsSync(join(state, "outside"))).toBe(false);
});

test("a link to the project does not hide a state folder inside it", async () => {
  const project = dir("linked/project");
  const other = dir("linked/other");
  const link = linkDir(project, "linked/project-link");
  const state = join(link, "state");
  mkdirSync(state);
  writeFileSync(join(project, "srv.js"), "process.exit(0);\n");
  const item = outsideItem("mcp-server", "srv", { command: "node", args: ["./srv.js"] }, { layer: "project", definedIn: ".koichi/config.json", projectRoot: project });
  const approvals = new OutsideApprovals(state);
  approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
  const launcher = new OutsideLauncher({ stateDir: state, approvals });
  try {
    expect(() => launcher.start(item, { sessionId: "s1", projectRoot: other, onOutput: () => {} })).toThrow("inside the project");
  } finally {
    await launcher.close();
  }
  expect(existsSync(join(project, "state", "outside"))).toBe(false);
});

test("a missing variable stops the start before the work folder is created", async () => {
  const project = dir("missing-var/project");
  const state = dir("missing-var/state");
  writeFileSync(join(project, "srv.js"), "process.exit(0);\n");
  const item = outsideItem(
    "mcp-server",
    "srv",
    { command: "node", args: ["./srv.js"], env: { AUTH: "Bearer ${NOT_SET_FOR_START_TEST}" } },
    { layer: "project", definedIn: ".koichi/config.json", projectRoot: project },
  );
  const approvals = new OutsideApprovals(state);
  approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NOT_SET_FOR_START_TEST;
  const launcher = new OutsideLauncher({ stateDir: state, approvals, env });
  try {
    expect(() => launcher.start(item, { sessionId: "s1", projectRoot: project, onOutput: () => {} })).toThrow("NOT_SET_FOR_START_TEST is not set");
  } finally {
    await launcher.close();
  }
  expect(existsSync(join(state, "outside"))).toBe(false);
});

test("a bare program name is skipped in both project folders and through links", async () => {
  const project = dir("bare/project");
  const other = dir("bare/other");
  const realBin = dir("bare/real-bin");
  const projectBin = dir("bare/project/bin");
  const otherBin = dir("bare/other/bin");
  const state = dir("bare/state");
  const exe = process.platform === "win32" ? "eviltool.exe" : "eviltool";
  writeFileSync(join(realBin, exe), "real program\n");
  writeFileSync(join(projectBin, exe), "project program\n");
  writeFileSync(join(otherBin, exe), "other program\n");
  const link = linkDir(project, "bare/project-link");
  const pathext = process.platform === "win32" ? { PATHEXT: ".EXE" } : {};
  const item = outsideItem("mcp-server", "bare", { command: "eviltool" }, { layer: "project", definedIn: ".koichi/config.json", projectRoot: project });
  const approvals = new OutsideApprovals(state);
  approvals.approve(item, inspectItem(item, { projectRoot: project, env: { PATH: realBin, ...pathext } }), person);
  const pathThroughLink = [`${join(link, "bin")}`, otherBin, realBin].join(delimiter);
  const launcher = new OutsideLauncher({ stateDir: state, approvals, env: { PATH: pathThroughLink, ...pathext } });
  try {
    const seen = launcher.approvedNow(item, other);
    const real = (p: string) => (process.platform === "win32" ? realpathSync.native(p).toLowerCase() : realpathSync.native(p));
    expect(real(seen.start!.file)).toBe(real(join(realBin, exe)));
  } finally {
    await launcher.close();
  }

  const onlyProject = new OutsideLauncher({ stateDir: state, approvals, env: { PATH: join(link, "bin"), ...pathext } });
  try {
    expect(() => onlyProject.approvedNow(item, other)).toThrow("not found");
  } finally {
    await onlyProject.close();
  }
});

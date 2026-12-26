import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containsLoadedSecret } from "../src/core/scrub.ts";
import { isPidAlive } from "../src/core/state-dir.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { NotApprovedError, OutsideLauncher } from "../src/outside/launch.ts";
import type { OutsideProcess } from "../src/outside/process.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
const limits = { limitMs: 10_000, stallMs: 10_000, maxOutputBytes: 1 << 20 };
// Answers each input line; "child" starts a process of its own that would live for a minute.
const SERVER = `
const { spawn } = require("node:child_process");
const say = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "env") say({ env: process.env, cwd: process.cwd(), args: process.argv.slice(2) });
  if (line === "child") say({ child: spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" }).pid });
  if (line === "flood") process.stdout.write("x".repeat(200000));
  if (line === "bye") process.stdout.write(JSON.stringify({ bye: true }) + "\\n", () => process.exit(3));
});
process.stderr.write("server is up");
`;

let base: string;
let project: string;
let stateDir: string;
let approvals: OutsideApprovals;
let launcher: OutsideLauncher;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-launch-")));
});
beforeEach(() => {
  const dir = mkdtempSync(join(base, "t-"));
  project = join(dir, "project");
  stateDir = join(dir, "state");
  mkdirSync(project);
  mkdirSync(stateDir);
  writeFileSync(join(project, "server.js"), SERVER);
  approvals = new OutsideApprovals(stateDir);
  launcher = new OutsideLauncher({ stateDir, approvals, recheckMs: 50 });
});
afterEach(() => launcher.close());
afterAll(() => rmSync(base, { recursive: true, force: true }));

function server(name = "docs", raw: Record<string, unknown> = {}) {
  return outsideItem("mcp-server", name, { command: "node", args: ["./server.js"], ...raw }, { layer: "project", definedIn: ".koichi/config.json", projectRoot: project });
}

function approve(item: ReturnType<typeof server>): void {
  approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
}

function start(item: ReturnType<typeof server>, by: OutsideLauncher = launcher, opts: { sessionId?: string; startLimitMs?: number } = {}) {
  let text = "";
  let wake = (): void => {};
  const p = by.start(item, {
    sessionId: "s1",
    projectRoot: project,
    ...opts,
    onOutput: (chunk) => {
      text += chunk.toString("utf8");
      wake();
    },
  });
  const line = async (): Promise<any> => {
    while (!text.includes("\n")) await new Promise<void>((r) => (wake = r));
    const [first, ...rest] = text.split("\n");
    text = rest.join("\n");
    return JSON.parse(first!);
  };
  const ask = (q: string, l = limits): Promise<any> => {
    p.write(`${q}\n`);
    return p.call(line(), l);
  };
  return { p, ask, line };
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && isPidAlive(pid); i++) await Bun.sleep(50);
  return !isPidAlive(pid);
}

// Not expect().rejects: while Bun waits inside it, a large answer from the program is never read.
function failure(call: Promise<unknown>): Promise<string> {
  return call.then(() => "no failure", (e: Error) => e.message);
}

async function withChild(s: { p: OutsideProcess; ask(q: string): Promise<any> }): Promise<number[]> {
  const { child } = await s.ask("child");
  s.p.ready();
  expect(isPidAlive(child)).toBe(true);
  return [s.p.pid!, child];
}

describe("what may start", () => {
  test("nothing starts before a person approved it, and a changed script stops counting", async () => {
    const item = server();
    expect(() => start(item)).toThrow(NotApprovedError);
    expect(existsSync(join(stateDir, "outside"))).toBe(false);
    approve(item);
    const s = start(item);
    expect((await s.ask("env")).args).toEqual([]);
    await s.p.stop("done");
    appendFileSync(join(project, "server.js"), " ");
    expect(() => start(item)).toThrow("it changed since it was approved");
  });

  test("a second item beside an approved one stays off", () => {
    approve(server("docs"));
    expect(() => start(server("other"))).toThrow("nobody has approved it");
  });

  test("a damaged approval file starts nothing", () => {
    approve(server());
    writeFileSync(join(stateDir, "outside-approvals.json"), "{");
    expect(() => start(server())).toThrow("invalid");
  });

  test("a state folder inside the project starts nothing", () => {
    const inner = join(project, "state");
    mkdirSync(inner);
    const store = new OutsideApprovals(inner);
    const item = server();
    store.approve(item, inspectItem(item, { projectRoot: project }), person);
    expect(() => start(item, new OutsideLauncher({ stateDir: inner, approvals: store }))).toThrow("inside the project");
  });
});

describe("what it starts with", () => {
  test("only allowed and named variables, outside the project, and the values are scrubbed", async () => {
    const value = ["outside", "launch", "value", "1"].join("-");
    const env = { ...process.env, KOICHI_PROVIDER_KEY: "not-for-programs", UNRELATED: "no", DOCS_KEY: value };
    const own = new OutsideLauncher({ stateDir, approvals, env });
    const item = server("docs", { env: { API_KEY: "${DOCS_KEY}", MODE: "read" } });
    approve(item);
    const got = await start(item, own).ask("env");
    await own.close();
    expect(got.env.API_KEY).toBe(value);
    expect(got.env.MODE).toBe("read");
    for (const name of ["KOICHI_PROVIDER_KEY", "UNRELATED", "DOCS_KEY"]) expect(got.env[name]).toBeUndefined();
    expect(realpathSync(got.cwd)).toBe(realpathSync(join(stateDir, "outside", "mcp-server-docs")));
    expect(containsLoadedSecret(value)).toBe(true);
  });

  test("arguments arrive as they are, with no shell in between", async () => {
    const args = ["a b", "$HOME", "%PATH%", "& calc", 'say "hi"', "*"];
    const item = server("docs", { args: ["./server.js", ...args] });
    approve(item);
    expect((await start(item).ask("env")).args).toEqual(args);
  });
});

describe("when it stops", () => {
  test("removing the approval stops the program and everything it started", async () => {
    approve(server());
    const s = start(server());
    const pids = await withChild(s);
    const open = failure(s.ask("nothing"));
    approvals.remove("mcp-server", "docs");
    expect(await open).toContain("approval was removed");
    for (const pid of pids) expect(await gone(pid)).toBe(true);
  });

  test("an approval removed by another process stops it too", async () => {
    approve(server());
    const pids = await withChild(start(server()));
    new OutsideApprovals(stateDir).remove("mcp-server", "docs");
    for (const pid of pids) expect(await gone(pid)).toBe(true);
  });

  test("a session's end stops only its own programs, and shutdown stops the rest", async () => {
    approve(server());
    const one = await withChild(start(server(), launcher, { sessionId: "s1" }));
    const two = await withChild(start(server(), launcher, { sessionId: "s2" }));
    await launcher.stopSession("s1");
    for (const pid of one) expect(await gone(pid)).toBe(true);
    for (const pid of two) expect(isPidAlive(pid)).toBe(true);
    await launcher.close();
    for (const pid of two) expect(await gone(pid)).toBe(true);
    expect(() => start(server())).toThrow("shutting down");
  });

  test("each limit stops the program and names itself", async () => {
    approve(server());
    const slow = start(server(), launcher, { startLimitMs: 100 });
    await slow.p.exited;
    expect(slow.p.endReason).toBe("did not start within 100 ms");
    const cases = [
      ["nothing", { ...limits, limitMs: 200 }, "longer than 200 ms"],
      ["nothing", { ...limits, stallMs: 200 }, "silent for 200 ms"],
      ["flood", { ...limits, maxOutputBytes: 1000 }, "more than 1000 bytes"],
    ] as const;
    for (const [question, limit, message] of cases) {
      const s = start(server());
      const pids = await withChild(s);
      expect(await failure(s.ask(question, limit))).toContain(message);
      for (const pid of pids) expect(await gone(pid)).toBe(true);
      expect(() => s.p.write("env\n")).toThrow(message);
    }
  });

  test("the last answer before an exit still arrives", async () => {
    approve(server());
    const s = start(server());
    expect(await s.ask("bye")).toEqual({ bye: true });
    await s.p.exited;
    expect(s.p.exitCode).toBe(3);
    expect(s.p.endReason).toBe("ended with code 3");
    expect(s.p.stderrTail()).toContain("server is up");
  });
});

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { localConfigPath, projectConfigPath } from "../src/config/operator.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { hookOutsideItemsForProject } from "../src/runtime/hooks-home.ts";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { handleOutsideMethod } from "../src/daemon/outside-methods.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { OutsideApprovals, outsideApprovalsPath } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { OutsideListResult } from "../src/protocol/outside.ts";
import { runOutsideCommand, type OutsideIO } from "../src/runtime/outside-cmd.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const INFO = { name: "test", version: "0", kind: "human" } as const;
const made: string[] = [];
let stateDir: string;
let project: string;
let db: ReturnType<typeof openLog>;
let daemon: Daemon;
let person: DaemonClient;

beforeEach(async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "outside-methods-")));
  made.push(base);
  stateDir = join(base, "state");
  project = join(base, "proj");
  mkdirSync(stateDir);
  mkdirSync(project);
  writeFileSync(join(project, "a.js"), "1");
  writeFileSync(join(project, "b.js"), "1");
  db = openLog(":memory:");
  daemon = await startDaemon({
    catalog: defaultCatalog(),
    stateDir,
    db,
    pollMs: 10,
    outsideItems: (projectRoot) =>
      ["a", "b"].map((n) => outsideItem("mcp-server", n, { command: "node", args: [`./${n}.js`] }, { layer: "project", definedIn: "config.json", projectRoot })),
  });
  person = await connectLocal({ stateDir }, INFO);
});
afterEach(async () => {
  await person.close();
  await daemon.close();
  db.close();
});
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

async function list(): Promise<OutsideListResult> {
  return OutsideListResult.parse(await person.request("outside.list", { projectRoot: project }));
}
const states = async () => Object.fromEntries((await list()).items.map((i) => [i.name, i.state]));
const approveArgs = async (name: string) => ({ projectRoot: project, kind: "mcp-server", name, hash: (await list()).items.find((i) => i.name === name)!.hash });
const codeOf = (call: Promise<unknown>) => call.then(() => "no error", (e: { code?: unknown }) => e.code);

async function other(kind: "human" | "agent", scopes: string[], projects?: string[]): Promise<DaemonClient> {
  const keys = generateKeyPair();
  const { client } = await person.request<{ client: { clientId: string } }>("clients.add", { name: `${kind}-${scopes.length}`, kind, scopes, publicKey: keys.publicKey, ...(projects ? { projects } : {}) });
  const host = person.hello["host"] as { daemonId: string; publicKey: string };
  const credential = { daemonId: host.daemonId, clientId: client.clientId, privateKey: keys.privateKey, hostFingerprint: fingerprint(host.publicKey) };
  return connectLocal({ stateDir, credential }, { ...INFO, kind });
}

function io(answer: boolean) {
  const out: string[] = [];
  const asked: string[] = [];
  const it: OutsideIO = { stdout: (s) => out.push(s), stderr: (s) => out.push(s), confirm: async (q) => (asked.push(q), answer) };
  return { it, asked, text: () => out.join("") };
}

describe("outside programs through the daemon", () => {
  test("one yes turns on one item, and taking it back turns it off", async () => {
    expect(await states()).toEqual({ a: "new", b: "new" });
    await person.request("outside.approve", await approveArgs("a"));
    expect(await states()).toEqual({ a: "approved", b: "new" });
    expect(await person.request<unknown>("outside.remove", { kind: "mcp-server", name: "a" })).toEqual({ removed: 1 });
    expect(await states()).toEqual({ a: "new", b: "new" });
  });

  test("a yes to a card that is out of date is refused", async () => {
    const args = await approveArgs("a");
    writeFileSync(join(project, "a.js"), "2");
    expect(await codeOf(person.request("outside.approve", args))).toBe(ERROR_CODES.invalid_state);
    expect((await list()).approvals).toEqual([]);
  });

  test("an agent with every scope, and a person without admin, are refused", async () => {
    const args = await approveArgs("a");
    for (const [kind, scopes] of [["agent", ["read", "operate", "approve", "admin"]], ["human", ["read", "operate", "approve"]]] as const) {
      const client = await other(kind, [...scopes]);
      expect(await codeOf(client.request("outside.approve", args))).toBe(ERROR_CODES.forbidden_scope);
      await client.close();
    }
    expect((await list()).approvals).toEqual([]);
  });

  test("a client kept to other folders cannot see or approve this one", async () => {
    const elsewhere = join(stateDir, "..", "elsewhere");
    mkdirSync(elsewhere);
    const args = await approveArgs("a");
    const client = await other("human", ["read", "admin"], [elsewhere]);
    expect(await codeOf(client.request("outside.list", { projectRoot: project }))).toBe(ERROR_CODES.forbidden_scope);
    expect(await codeOf(client.request("outside.approve", args))).toBe(ERROR_CODES.forbidden_scope);
    await person.request("outside.approve", args);
    expect(await codeOf(client.request("outside.remove", { kind: "mcp-server", name: "a" }))).toBe(ERROR_CODES.forbidden_scope);
    expect(await states()).toEqual({ a: "approved", b: "new" });
    await client.close();
  });

  test("a client kept to this folder can list it but cannot approve, since approvals count everywhere", async () => {
    const args = await approveArgs("a");
    const client = await other("human", ["read", "admin"], [project]);
    try {
      const approveErr = await client.request("outside.approve", args).then(
        () => "",
        (e: Error) => e.message,
      );
      expect(await codeOf(client.request("outside.approve", args))).toBe(ERROR_CODES.forbidden_scope);
      const removeErr = await client.request("outside.remove", { kind: "mcp-server", name: "a" }).then(
        () => "",
        (e: Error) => e.message,
      );
      expect(approveErr).toBe(removeErr);
      expect((await list()).approvals).toEqual([]);
      expect((await client.request<OutsideListResult>("outside.list", { projectRoot: project })).items.map((i) => i.name)).toEqual(["a", "b"]);
    } finally {
      await client.close();
    }
  });

  test("with sign-in switched off nobody can approve", () => {
    const item = outsideItem("mcp-server", "a", { command: "node", args: ["./a.js"] }, { layer: "project", definedIn: "config.json", projectRoot: project });
    const approvals = new OutsideApprovals(stateDir);
    const params = { projectRoot: project, kind: "mcp-server", name: "a", hash: inspectItem(item, { projectRoot: project }).hash };
    expect(() => handleOutsideMethod("outside.approve", params, { client: null } as ConnectionContext, { approvals, outsideItems: () => [item] })).toThrow("only a signed-in person");
    expect(approvals.list()).toEqual([]);
  });

  test("a damaged record file approves nothing and is left as it is", async () => {
    const args = await approveArgs("a");
    writeFileSync(outsideApprovalsPath(stateDir), "{");
    expect(await codeOf(person.request("outside.approve", args))).toBe(ERROR_CODES.invalid_state);
    expect(await Bun.file(outsideApprovalsPath(stateDir)).text()).toBe("{");
  });

  test("approve takes only strict item names, while remove takes any stored name", async () => {
    const args = await approveArgs("a");
    for (const name of ["Bad Name", "a\u001b[31m", "a\nb", "Bad_Name", "a".repeat(33)]) {
      expect(await codeOf(person.request("outside.approve", { ...args, name }))).toBe(ERROR_CODES.invalid_params);
    }
    writeFileSync(
      outsideApprovalsPath(stateDir),
      JSON.stringify({
        version: 1,
        approvals: [
          {
            kind: "mcp-server",
            name: "Old Name",
            hash: "a".repeat(64),
            parts: {},
            pins: [],
            by: { clientId: "c1", name: "Old Person" },
            at: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    expect(await person.request("outside.remove", { kind: "mcp-server", name: "Old Name" })).toEqual({ removed: 1 });
  });

  test("error messages escape control characters from folders", async () => {
    const badDir = join(project, "no\u001b[31mDIR\n");
    const dirErr = await person.request("outside.list", { projectRoot: badDir }).then(
      () => "",
      (e: Error) => e.message,
    );
    expect(dirErr).not.toMatch(/[\x1b\n\r]/);
    expect(dirErr).toContain("\\u{1b}");
    expect(dirErr).toContain("\\u{a}");
  });
});

describe("koichi outside", () => {
  const run = (argv: string[], it: OutsideIO) => runOutsideCommand(argv, { stateDir, projectRoot: project, io: it });

  test("shows the card, asks once, then approves and removes", async () => {
    const yes = io(true);
    expect((await run(["approve", "mcp-server", "a"], yes.it)).exitCode).toBe(0);
    expect(yes.text()).toContain("Command: node ./a.js");
    expect(yes.text()).toContain("runs with your full rights");
    expect(yes.asked).toHaveLength(1);
    const listed = io(true);
    await run(["list"], listed.it);
    expect(listed.text()).toContain("[approved]\n  mcp-server a");
    await run(["remove", "mcp-server", "a"], listed.it);
    expect(await states()).toEqual({ a: "new", b: "new" });
  });

  test("no answer from a person means no approval", async () => {
    const no = io(false);
    expect((await run(["approve", "mcp-server", "a"], no.it)).exitCode).not.toBe(0);
    expect(existsSync(outsideApprovalsPath(stateDir))).toBe(false);
  });

  test("printed names and errors are escaped", async () => {
    writeFileSync(
      outsideApprovalsPath(stateDir),
      JSON.stringify({
        version: 1,
        approvals: [
          {
            kind: "mcp-server",
            name: "Old\u001b[31mName",
            hash: "a".repeat(64),
            parts: {},
            pins: [],
            by: { clientId: "c1", name: "Old\u001b[32mPerson" },
            at: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const shown = io(true);
    await run(["list"], shown.it);
    expect(shown.text()).toContain("Old\\u{1b}[31mName");
    expect(shown.text()).toContain("Old\\u{1b}[32mPerson");
    expect(shown.text()).not.toContain("\u001b");
    expect(shown.text()).not.toContain("\u001b[32m");

    const json = io(true);
    await run(["list", "--json"], json.it);
    const parsed = JSON.parse(json.text()) as OutsideListResult;
    expect(parsed.approvals[0]!.name).toBe("Old\\u{1b}[31mName");
    expect(json.text()).not.toContain("\u001b");

    const bad = io(false);
    expect((await run(["approve", "mcp-server", "bad\u001b[31mName"], bad.it)).exitCode).not.toBe(0);
    expect(bad.text()).toContain("bad\\u{1b}[31mName");
    expect(bad.text()).not.toContain("\u001b");
  });

  test("a script that pipes in a yes approves nothing", async () => {
    const cli = join(import.meta.dir, "..", "src", "runtime", "cli.ts");
    const child = spawn(process.execPath, [cli, "outside", "approve", "mcp-server", "a", "--state-dir", stateDir, "--project-root", project], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let text = "";
    child.stdout.on("data", (d: Buffer) => (text += d));
    child.stderr.on("data", (d: Buffer) => (text += d));
    child.stdin.end("y\ny\n");
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect(text).toContain("a person must answer y at a terminal");
    expect(code).not.toBe(0);
    expect(new OutsideApprovals(stateDir).list()).toEqual([]);
  });

  test("outside.list reports errors for local and project hooks shadowed by a user hook", () => {
    const userPath = userConfigPathForState(stateDir);
    const projPath = projectConfigPath(project);
    const locPath = localConfigPath(project);
    mkdirSync(dirname(userPath), { recursive: true });
    mkdirSync(dirname(projPath), { recursive: true });
    writeFileSync(join(project, "u.js"), "1");
    writeFileSync(join(project, "p.js"), "1");
    writeFileSync(join(project, "l.js"), "1");
    writeFileSync(userPath, JSON.stringify({ hooks: { clash: { job: "notify", command: "node", args: [join(project, "u.js")] } } }));
    writeFileSync(locPath, JSON.stringify({ hooks: { clash: { job: "notify", command: "node", args: ["./l.js"] } } }));
    writeFileSync(projPath, JSON.stringify({ hooks: { clash: { job: "notify", command: "node", args: ["./p.js"] }, solo: { job: "notify", command: "node", args: ["./p.js"] } } }));

    const ctx: ConnectionContext = {
      connectionId: "c1",
      channel: "pipe",
      client: { clientId: "h1", name: "owner", kind: "human", scopes: ["admin"], projects: [] },
      closed: false,
      bufferedBytes: () => 0,
      sendNotification: () => {},
      close: () => {},
    };
    const res = handleOutsideMethod("outside.list", { projectRoot: project }, ctx, {
      approvals: new OutsideApprovals(stateDir),
      stateDir,
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    }) as OutsideListResult;
    expect(res.items.map((i) => i.name)).toEqual(["clash", "solo"]);
    expect(res.errors).toHaveLength(2);
    expect(res.errors.some((e) => e.includes(locPath) && e.includes("already has one with that name"))).toBe(true);
    expect(res.errors.some((e) => e.includes(projPath) && e.includes("already has one with that name"))).toBe(true);
  });
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killRunBackgroundProcesses } from "../src/tools/run_cmd/background.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { childEnv } from "../src/tools/run_cmd/env.ts";
import { hardenGitStageSpecs } from "../src/tools/run_cmd/git-harden.ts";

const LOGIN = `Basic ${Buffer.from("person:pw").toString("base64")}`;
const KEYS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"];
let base: string;
let work: string;
let seen: string[];
let server: ReturnType<typeof Bun.serve>;
let saved: Record<string, string | undefined>;

const git = (...args: string[]) => expect(spawnSync("git", args, { cwd: work }).status).toBe(0);
const helper = (user: string, mark = "") => `!f() { ${mark}echo username=${user}; echo password=pw; }; f`;

async function harden(args: string[]) {
  const specs = await hardenGitStageSpecs([{ file: "git", args } as never], [["git", ...args]], {
    projectRoot: work,
    cwd: work,
    baseEnv: childEnv(work),
    stateDir: join(base, "state"),
  });
  return specs[0]! as unknown as { args: string[]; env: Record<string, string> };
}

async function run(...args: string[]) {
  const spec = await harden(args);
  const child = spawn("git", spec.args, { cwd: work, env: spec.env, stdio: "ignore", timeout: 20000 });
  await new Promise((done) => child.on("close", done));
}

function globalHelper(key: string, value: string) {
  git("config", "--file", process.env["GIT_CONFIG_GLOBAL"]!, "--add", key, value);
}

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  base = realpathSync(mkdtempSync(join(tmpdir(), "git-push-login-")));
  work = join(base, "work");
  mkdirSync(work);
  writeFileSync(join(base, "global"), "");
  process.env["GIT_CONFIG_GLOBAL"] = join(base, "global");
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  seen = [];
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const auth = req.headers.get("authorization");
      if (auth === null) return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="t"' } });
      seen.push(auth);
      return new Response("", { status: 403 });
    },
  });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=w", "-c", "user.email=w@example.com", "commit", "-q", "--allow-empty", "-m", "x");
  git("remote", "add", "origin", `http://127.0.0.1:${server.port}/r.git`);
});

afterEach(async () => {
  await server.stop(true);
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(base, { recursive: true, force: true });
});

test("a push uses the person's saved login", async () => {
  globalHelper("credential.helper", helper("person"));
  await run("push", "origin", "main");
  expect(seen[0]).toBe(LOGIN);
}, 30000);

test("a login saved for one site works too", async () => {
  globalHelper(`credential.http://127.0.0.1:${server.port}.helper`, helper("person"));
  await run("push", "origin", "main");
  expect(seen[0]).toBe(LOGIN);
}, 30000);

test("other git commands do not get the login", async () => {
  globalHelper("credential.helper", helper("person"));
  await run("fetch", "origin");
  await run("ls-remote", "origin");
  await run("pull", "origin", "main");
  expect(seen).toEqual([]);
  expect((await harden(["fetch", "origin"])).args).toContain("credential.helper=");
}, 30000);

test("a repo with its own helpers gets no login and they never run", async () => {
  const mark = join(base, "ran").replaceAll("\\", "/");
  globalHelper("credential.helper", helper("person"));
  git("config", "credential.helper", helper("repo", `touch '${mark}'; `));
  git("config", `credential.http://127.0.0.1:${server.port}.helper`, helper("repo", `touch '${mark}'; `));
  await run("push", "origin", "main");
  expect(seen).toEqual([]);
  expect(existsSync(mark)).toBe(false);
}, 30000);

test("a real push leaves the login out of its result and off the disk", async () => {
  globalHelper("credential.helper", helper("person"));
  const ctx = { projectRoot: work, runId: "push-login", stateDir: join(base, "state") };
  const results: unknown[] = [await runCmdTool.run({ command: "git push origin main" }, ctx)];
  expect(seen).toEqual([LOGIN]);
  for (const background of ["run", "detached"]) {
    const started = await runCmdTool.run({ command: "git push origin main", background }, ctx);
    const count = seen.length + 1;
    for (let i = 0; i < 400 && seen.length < count; i++) await Bun.sleep(25);
    results.push(started, await runCmdTool.run({ readHandle: (started as { handle: string }).handle }, ctx));
  }
  expect(seen).toEqual([LOGIN, LOGIN, LOGIN]);
  const files = readdirSync(base, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name !== "global");
  expect(files.some((f) => f.name === "processes.json")).toBe(true);
  const text = [JSON.stringify(results), ...files.map((f) => readFileSync(join(f.parentPath, f.name), "latin1"))].join("\n");
  for (const part of ["username=person", "password=pw", LOGIN]) expect(text).not.toContain(part);
  await killRunBackgroundProcesses("push-login");
}, 60000);

for (const [key, value] of [
  ["credential.trace", "/tmp/x"],
  ["credential.https://example.com.provider", "generic"],
  ["http.sslVerify", "false"],
  ["http.https://example.com.sslVerify", "false"],
  ["http.proxy", "http://127.0.0.1:9"],
  ["remote.origin.proxy", "http://127.0.0.1:9"],
  ["http.curloptResolve", "example.com:443:127.0.0.1"],
  ["push.recurseSubmodules", "on-demand"],
  ["submodule.recurse", "true"],
]) {
  test(`a repo that sets ${key} gets no login`, async () => {
    globalHelper("credential.helper", helper("person"));
    git("config", key!, value!);
    const spec = await harden(["push", "origin", "main"]);
    expect(spec.args).toContain("credential.helper=");
    expect(JSON.stringify(spec.env)).not.toContain("username=person");
  }, 30000);
}

test("the repo named with -C is the one checked", async () => {
  globalHelper("credential.helper", helper("person"));
  expect(JSON.stringify((await harden(["-C", work, "push", "origin", "main"])).env)).toContain("username=person");
  const other = join(base, "other");
  git("init", "-q", other);
  git("-C", other, "config", "http.sslVerify", "false");
  for (const at of [["-C", other], ["--git-dir", join(other, ".git")]]) {
    expect(JSON.stringify((await harden([...at, "push", "origin", "main"])).env)).not.toContain("username=person");
  }
}, 30000);

test("a repo setting written without a value still counts", async () => {
  globalHelper("credential.helper", helper("person"));
  appendFileSync(join(work, ".git", "config"), "[submodule]\n\trecurse\n");
  expect(JSON.stringify((await harden(["push", "origin", "main"])).env)).not.toContain("username=person");
}, 30000);

test("a push that also pushes submodules gets no login", async () => {
  globalHelper("credential.helper", helper("person"));
  const spec = await harden(["push", "--recurse-submodules=on-demand", "origin", "main"]);
  expect(JSON.stringify(spec.env)).not.toContain("username=person");
}, 30000);

test("the helper stays out of the command line", async () => {
  globalHelper("credential.helper", helper("person"));
  expect((await harden(["push", "origin", "main"])).args.join(" ")).not.toContain("username=person");
}, 30000);

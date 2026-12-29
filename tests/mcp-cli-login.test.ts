import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_KEYCHAIN_MESSAGE } from "../src/mcp/login/index.ts";
import { loadMcpServers } from "../src/config/mcp.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";
import { MemoryKeychain, startFakeHttpMcp } from "./mcp-http-fixture.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];
const envs: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const env of envs.splice(0).reverse()) await env.close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(servers: Record<string, Record<string, unknown>>) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-cli-login-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  const write = (next: Record<string, Record<string, unknown>>) => {
    writeFileSync(userConfig, JSON.stringify({ mcp: { servers: next } }, null, 2), "utf8");
  };
  write(servers);
  return { base, stateDir, projectRoot, userConfig, write };
}

function approve(stateDir: string, projectRoot: string, userConfig: string, name?: string) {
  const config = loadMcpServers({ userPath: userConfig, projectRoot, warnings: [] });
  const approvals = new OutsideApprovals(stateDir);
  for (const entry of config.servers) {
    if (name !== undefined && entry.item.name !== name) continue;
    approvals.approve(entry.item, inspectItem(entry.item, { projectRoot }), {
      clientId: "tester",
      name: "Tester",
      kind: "human",
      scopes: ["admin"],
    });
  }
}

function makeIO(opts: { interactive?: boolean; answer?: boolean; onConfirm?: () => void } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const io: McpCommandIO = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    interactive: opts.interactive ?? true,
    confirm: async (question) => {
      asked.push(question);
      opts.onConfirm?.();
      return opts.answer ?? true;
    },
  };
  return { io, asked, out: () => out.join(""), err: () => err.join("") };
}

async function fakeEnv(opts: Parameters<typeof startFakeHttpMcp>[0] = {}) {
  const env = await startFakeHttpMcp(opts);
  envs.push(env);
  return env;
}

describe("koichi mcp login and logout", () => {
  test("login shows both hosts, asks first, never prints login values, and list uses local knowledge only", async () => {
    const env = await fakeEnv();
    const s = setup({ api: { url: env.mcpUrl } });
    approve(s.stateDir, s.projectRoot, s.userConfig);
    const keychain = new MemoryKeychain();
    const opened: URL[] = [];
    const order: string[] = [];
    const cap = makeIO({
      onConfirm: () => {
        order.push("confirm");
      },
    });
    const res = await runMcpCommand(["login", "api"], {
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      io: cap.io,
      keychain,
      openBrowser: async (url) => {
        order.push("open");
        opened.push(url);
        expect(opened).toHaveLength(1);
        await env.driveBrowser(url);
      },
    });
    expect(res.exitCode).toBe(0);
    const lines = cap.out().trimEnd().split("\n");
    expect(lines).toContain(`Server host: ${new URL(env.mcpUrl).host}`);
    expect(lines).toContain(`Login page host: ${new URL(env.authUrl).host}`);
    expect(order).toEqual(["confirm", "open"]);
    expect(cap.asked).toHaveLength(1);
    expect(cap.asked[0]).toContain("browser");
    expect(opened).toHaveLength(1);
    const stateValue = opened[0]!.searchParams.get("state")!;
    expect(stateValue.length).toBeGreaterThan(10);
    const printed = `${cap.out()}\n${cap.err()}`;
    for (const value of [env.issuedAccess[0]!, env.issuedRefresh[0]!, stateValue]) {
      expect(printed).not.toContain(value);
    }
    expect(env.counts.token).toBe(1);

    const beforeList = { mcp: env.mcpRequests, register: env.counts.register, token: env.counts.token, refresh: env.counts.refresh };
    const listCap = makeIO({ interactive: false });
    const list = await runMcpCommand(["list"], { stateDir: s.stateDir, projectRoot: s.projectRoot, io: listCap.io, keychain });
    expect(list.exitCode).toBe(0);
    expect(listCap.out()).toContain("  host: 127.0.0.1");
    expect(listCap.out()).toContain("  login: logged in");
    expect({ mcp: env.mcpRequests, register: env.counts.register, token: env.counts.token, refresh: env.counts.refresh }).toEqual(beforeList);

    const expiredCap = makeIO({ interactive: false });
    await runMcpCommand(["list"], {
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      io: expiredCap.io,
      keychain,
      now: () => Date.now() + 3 * 3600 * 1000,
    });
    expect(expiredCap.out()).toContain("  login: login expired");
  });

  test("list says needs login with no stored login and never contacts the server", async () => {
    const env = await fakeEnv();
    const s = setup({ api: { url: env.mcpUrl } });
    const cap = makeIO({ interactive: false });
    const res = await runMcpCommand(["list"], { stateDir: s.stateDir, projectRoot: s.projectRoot, io: cap.io, keychain: new MemoryKeychain() });
    expect(res.exitCode).toBe(0);
    expect(cap.out()).toContain("  host: 127.0.0.1");
    expect(cap.out()).toContain("  login: needs login");
    expect(env.mcpRequests).toBe(0);
    expect(env.counts).toEqual({ register: 0, token: 0, refresh: 0, revoke: 0 });
  });

  test("login refuses without a terminal, approval, address, keychain or with an Authorization header", async () => {
    const env = await fakeEnv();
    const s = setup({
      api: { url: env.mcpUrl },
      auth: { url: env.mcpUrl, headers: { Authorization: "Bearer literal" } },
      local: { command: process.execPath, args: ["-e", "0"] },
    });
    const keychain = new MemoryKeychain();

    const noTerm = makeIO({ interactive: false });
    expect((await runMcpCommand(["login", "api"], { stateDir: s.stateDir, projectRoot: s.projectRoot, io: noTerm.io, keychain })).exitCode).toBe(1);
    expect(noTerm.err()).toContain("interactive terminal");

    const unapproved = makeIO();
    const unapprovedRes = await runMcpCommand(["login", "api"], { stateDir: s.stateDir, projectRoot: s.projectRoot, io: unapproved.io, keychain });
    expect(unapprovedRes.exitCode).toBe(1);
    expect(unapproved.err()).toContain("not approved");
    expect(unapproved.err()).toContain("koichi outside approve mcp-server api");
    expect(env.mcpRequests).toBe(0);
    expect(env.counts.register).toBe(0);

    approve(s.stateDir, s.projectRoot, s.userConfig, "api");
    approve(s.stateDir, s.projectRoot, s.userConfig, "auth");
    const noKeychain = makeIO();
    const noKeyRes = await runMcpCommand(["login", "api"], { stateDir: s.stateDir, projectRoot: s.projectRoot, io: noKeychain.io, keychain: null });
    expect(noKeyRes.exitCode).toBe(1);
    expect(noKeychain.err()).toContain(NO_KEYCHAIN_MESSAGE);

    const header = makeIO();
    const headerRes = await runMcpCommand(["login", "auth"], { stateDir: s.stateDir, projectRoot: s.projectRoot, io: header.io, keychain });
    expect(headerRes.exitCode).toBe(1);
    expect(header.err()).toContain("Authorization header");

    const stdio = makeIO();
    const stdioRes = await runMcpCommand(["login", "local"], { stateDir: s.stateDir, projectRoot: s.projectRoot, io: stdio.io, keychain });
    expect(stdioRes.exitCode).toBe(1);
    expect(stdio.err()).toContain("not a web server");

    const missing = makeIO();
    const missingRes = await runMcpCommand(["login", "ghost"], { stateDir: s.stateDir, projectRoot: s.projectRoot, io: missing.io, keychain });
    expect(missingRes.exitCode).toBe(1);
    expect(missing.err()).toContain("no MCP server named");
    expect(env.mcpRequests).toBe(0);
  });

  test("login refuses a disabled server, and logout still works for disabled and unapproved servers without a terminal", async () => {
    const env = await fakeEnv();
    const s = setup({ api: { url: env.mcpUrl } });
    approve(s.stateDir, s.projectRoot, s.userConfig);
    const keychain = new MemoryKeychain();
    const opened: URL[] = [];
    const runLogin = () =>
      runMcpCommand(["login", "api"], {
        stateDir: s.stateDir,
        projectRoot: s.projectRoot,
        io: makeIO().io,
        keychain,
        openBrowser: async (url) => {
          opened.push(url);
          await env.driveBrowser(url);
        },
      });
    expect((await runLogin()).exitCode).toBe(0);
    expect(keychain.data.size).toBeGreaterThan(0);

    s.write({ api: { url: env.mcpUrl, disabled: true } });
    const disabledLogin = makeIO();
    const disabledRes = await runMcpCommand(["login", "api"], {
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      io: disabledLogin.io,
      keychain,
      openBrowser: async () => {
        opened.push(new URL("https://not-opened.example"));
      },
    });
    expect(disabledRes.exitCode).toBe(1);
    expect(disabledLogin.err()).toContain("disabled");

    const before = opened.length;
    const outDisabled = makeIO({ interactive: false });
    const logoutDisabled = await runMcpCommand(["logout", "api"], {
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      io: outDisabled.io,
      keychain,
    });
    expect(logoutDisabled.exitCode).toBe(0);
    expect(outDisabled.out()).toContain("had a login; it was removed");
    expect(keychain.data.size).toBe(0);
    expect(opened.length).toBe(before);

    s.write({ api: { url: env.mcpUrl } });
    expect((await runLogin()).exitCode).toBe(0);
    approve(s.stateDir, s.projectRoot, s.userConfig, "api");
    new OutsideApprovals(s.stateDir).remove("mcp-server", "api");
    const logoutUnapproved = makeIO({ interactive: false });
    const res = await runMcpCommand(["logout", "api"], {
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      io: logoutUnapproved.io,
      keychain,
    });
    expect(res.exitCode).toBe(0);
    expect(logoutUnapproved.out()).toContain("had a login; it was removed");

    const noLogin = makeIO({ interactive: false });
    const again = await runMcpCommand(["logout", "api"], {
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      io: noLogin.io,
      keychain,
    });
    expect(again.exitCode).toBe(0);
    expect(noLogin.out()).toContain("had no login");
  });

  test("a browser that cannot open gives the person the full login address", async () => {
    const env = await fakeEnv();
    const s = setup({ api: { url: env.mcpUrl } });
    approve(s.stateDir, s.projectRoot, s.userConfig);
    const cap = makeIO();
    let driven: Promise<unknown> | undefined;
    const stdout = cap.io.stdout;
    cap.io.stdout = (data) => {
      stdout(data);
      const address = /^(http\S+)$/m.exec(data)?.[1];
      if (address) driven = env.driveBrowser(new URL(address));
    };
    const res = await runMcpCommand(["login", "api"], {
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      io: cap.io,
      keychain: new MemoryKeychain(),
      openBrowser: async () => {
        throw new Error("no browser here");
      },
    });
    await driven;
    expect(res.exitCode).toBe(0);
    expect(cap.err()).toContain("could not open a web browser");
    const printed = `${cap.out()}\n${cap.err()}`;
    for (const value of [env.issuedAccess[0]!, env.issuedRefresh[0]!]) expect(printed).not.toContain(value);
  });

  test("declining the prompt opens no browser and Ctrl+C ends login cleanly", async () => {
    const env = await fakeEnv();
    const s = setup({ api: { url: env.mcpUrl } });
    approve(s.stateDir, s.projectRoot, s.userConfig);
    const keychain = new MemoryKeychain();
    let opened = 0;
    const declined = makeIO({ answer: false });
    const res = await runMcpCommand(["login", "api"], {
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      io: declined.io,
      keychain,
      openBrowser: async () => {
        opened++;
      },
    });
    expect(res.exitCode).toBe(1);
    expect(opened).toBe(0);
    expect(keychain.data.size).toBe(0);
    expect(declined.err()).toContain("Login was cancelled.");

    const controller = new AbortController();
    let confirmReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      confirmReached = resolve;
    });
    const out: string[] = [];
    const err: string[] = [];
    const io: McpCommandIO = {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      interactive: true,
      confirm: () => {
        confirmReached();
        return new Promise<boolean>(() => {});
      },
    };
    const pending = runMcpCommand(["login", "api"], {
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      io,
      keychain,
      signal: controller.signal,
      openBrowser: async () => {
        opened++;
      },
    });
    await reached;
    controller.abort();
    const stopped = await pending;
    expect(stopped.exitCode).toBe(1);
    expect(opened).toBe(0);
    expect(keychain.data.size).toBe(0);
    expect(err.join("")).toContain("Login was cancelled.");
  });

  test("login page host is shown in xn-- form and cleaned", async () => {
    const mcpUrl = "https://mcp.example.com/mcp";
    const idnIssuer = "https://bücher.example";
    const idnHost = new URL(idnIssuer).host;
    const s = setup({ api: { url: mcpUrl } });
    approve(s.stateDir, s.projectRoot, s.userConfig);
    const fakeFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const u = new URL(String(input));
      if (u.origin === "https://mcp.example.com" && u.pathname === "/.well-known/oauth-protected-resource") {
        return new Response(
          JSON.stringify({ resource: mcpUrl, authorization_servers: [idnIssuer] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.host === idnHost && u.pathname === "/.well-known/oauth-authorization-server") {
        return new Response(
          JSON.stringify({
            issuer: idnIssuer,
            authorization_endpoint: `${idnIssuer}/authorize`,
            token_endpoint: `${idnIssuer}/token`,
            registration_endpoint: `${idnIssuer}/register`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.host === idnHost && u.pathname === "/register") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            client_id: "cli-idn-123456",
            redirect_uris: parsed["redirect_uris"],
            grant_types: parsed["grant_types"],
            response_types: parsed["response_types"],
            token_endpoint_auth_method: "none",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };
    const keychain = new MemoryKeychain();
    const cap = makeIO({ answer: false });
    let opened = 0;
    const res = await runMcpCommand(["login", "api"], {
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      io: cap.io,
      keychain,
      fetchFor: () => fakeFetch,
      openBrowser: async () => {
        opened++;
      },
    });
    expect(res.exitCode).toBe(1);
    expect(opened).toBe(0);
    expect(cap.out()).toContain("Server host: mcp.example.com");
    expect(cap.out()).toContain("Login page host: xn--bcher-kva.example");
  });
});

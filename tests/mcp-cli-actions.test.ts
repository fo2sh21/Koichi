import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadMcpServers } from "../src/config/mcp.ts";
import { allowedToolsPath, openAllowedTools, type AllowedBy } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import type { McpListing, McpToolDefinition, McpToolState } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";

const made: string[] = [];
let savedUserConfig: string | undefined;

beforeAll(() => {
  savedUserConfig = process.env.KOICHI_USER_CONFIG;
});

afterAll(() => {
  if (savedUserConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = savedUserConfig;
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

interface Scratch {
  base: string;
  stateDir: string;
  projectRoot: string;
  userConfig: string;
  serverProgram: string;
}

let scratch: Scratch;

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-cli-actions-")));
  made.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const homeDir = join(base, "home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const userConfig = join(homeDir, "config.json");
  const serverProgram = join(base, "fake-mcp-server");
  writeFileSync(serverProgram, "this file is never started by a cli command\n", "utf8");
  process.env.KOICHI_USER_CONFIG = userConfig;
  scratch = { base, stateDir, projectRoot, userConfig, serverProgram };
});

afterEach(() => {
  if (savedUserConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = savedUserConfig;
});

const ADMIN: AllowedBy = { clientId: "tester", name: "Tester", kind: "human", scopes: ["admin"] };

function io(opts: { answer?: boolean; interactive?: boolean; onConfirm?: () => void } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const it: McpCommandIO = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    interactive: opts.interactive ?? true,
    confirm: async (q) => {
      asked.push(q);
      opts.onConfirm?.();
      return opts.answer ?? true;
    },
  };
  return { it, asked, out: () => out.join(""), err: () => err.join(""), lines: () => err.join("").split("\n").filter(Boolean) };
}

function writeUserConfig(args: string[] = ["--stdio", "serve"]): void {
  writeFileSync(
    scratch.userConfig,
    `${JSON.stringify({ mcp: { servers: { github: { command: scratch.serverProgram, args } } } }, null, 2)}\n`,
    "utf8",
  );
}

function approveServer(name: string): string {
  const warnings: string[] = [];
  const cfg = loadMcpServers({ userPath: scratch.userConfig, projectRoot: scratch.projectRoot, warnings });
  const entry = cfg.servers.find((s) => s.item.name === name)!;
  const seen = inspectItem(entry.item, { projectRoot: scratch.projectRoot });
  new OutsideApprovals(scratch.stateDir).approve(entry.item, seen, { clientId: "tester", name: "Tester", kind: "human", scopes: ["admin"] });
  return seen.hash;
}

function tool(name: string, description: string, properties: Record<string, unknown> = {}): McpToolDefinition {
  return { name, description, inputSchema: { type: "object", properties } };
}

function listing(tools: McpToolDefinition[]): McpListing {
  return { protocol: "legacy", tools, resources: [] };
}

function rememberedTool(itemHash: string, name: string): McpToolState {
  const state = openDefinitionStore(scratch.stateDir).get("github", itemHash);
  return state!.tools.find((t) => t.definition.name === name)!;
}

function run(args: string[], cap: ReturnType<typeof io>) {
  return runMcpCommand(args, { stateDir: scratch.stateDir, projectRoot: scratch.projectRoot, io: cap.it });
}

describe("koichi mcp allow", () => {
  test("shows description and schema as server text, asks, then writes that definition hash for the terminal person", async () => {
    writeUserConfig();
    const itemHash = approveServer("github");
    const store = openDefinitionStore(scratch.stateDir);
    store.remember("github", itemHash, listing([tool("get_issue", "Get one issue.", { id: { type: "string" } })]));
    const shown = rememberedTool(itemHash, "get_issue");

    const cap = io({ answer: true });
    const res = await run(["allow", "github__get_issue"], cap);
    expect(res.exitCode).toBe(0);
    expect(cap.err()).toBe("");
    const out = cap.out();
    expect(out).toContain("tool github__get_issue from MCP server github\n");
    expect(out).toContain("  state: on\n");
    expect(out).toContain("The description and schema below are text from the MCP server, not from Koichi.");
    expect(out).toContain("description (text from the server):\n  Get one issue.\n");
    expect(out).toContain('schema (text from the server):\n  {\n    "type": "object",\n    "properties": {\n      "id": {\n        "type": "string"\n      }\n    }\n  }\n');
    expect(out).toContain("always allowed github__get_issue; it will not ask again until that definition changes\n");
    expect(cap.asked).toHaveLength(1);
    expect(cap.asked[0]).toContain("Always allow github__get_issue?");
    const entries = openAllowedTools(scratch.stateDir).list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ tool: "github__get_issue", defHash: shown.defHash, by: { clientId: "koichi-mcp", name: "koichi mcp (terminal)" } });
    expect(openAllowedTools(scratch.stateDir).isAllowed("github__get_issue", shown.defHash)).toBe(true);
  });

  test("prints the tool before asking and scrubs server-written text", async () => {
    writeUserConfig();
    const itemHash = approveServer("github");
    const fakeKey = ["sk", "-", "abc12345678901234567890"].join("");
    const description = `line one \u001b[31mred\u001b[0m\u0007 ${fakeKey}\nline two`;
    const store = openDefinitionStore(scratch.stateDir);
    store.remember(
      "github",
      itemHash,
      listing([
        {
          name: "get_issue",
          description,
          inputSchema: {
            type: "object",
            description: `\u001b]0;title\u0007${fakeKey}`,
            properties: { [fakeKey]: { type: "string", description: "value" } },
          },
        },
      ]),
    );

    let atAsk = "";
    const cap = io({
      answer: true,
      onConfirm: () => {
        atAsk = cap.out();
      },
    });
    const res = await run(["allow", "github__get_issue"], cap);
    expect(res.exitCode).toBe(0);
    expect(atAsk).toContain("text from the server");
    expect(atAsk).toContain("  line one red [REDACTED:VALUE]\n  line two\n");
    const out = cap.out();
    expect(out).not.toContain(fakeKey);
    expect(out).not.toContain("\u001b");
    expect(out).not.toContain("\u0007");
    expect(out).not.toContain("[31m");
    expect(out).toContain("[REDACTED:VALUE]");
  });

  test("refuses without an interactive terminal and writes nothing", async () => {
    writeUserConfig();
    const itemHash = approveServer("github");
    openDefinitionStore(scratch.stateDir).remember("github", itemHash, listing([tool("get_issue", "Get one issue.")]));
    const cap = io({ interactive: false });
    const res = await run(["allow", "github__get_issue"], cap);
    expect(res.exitCode).toBe(1);
    expect(cap.out()).toBe("");
    expect(cap.err()).toBe("error: allow needs a person at an interactive terminal\n");
    expect(cap.asked).toHaveLength(0);
    expect(existsSync(allowedToolsPath(scratch.stateDir))).toBe(false);
  });

  test("answers nothing then fails plainly when the person says no", async () => {
    writeUserConfig();
    const itemHash = approveServer("github");
    openDefinitionStore(scratch.stateDir).remember("github", itemHash, listing([tool("get_issue", "Get one issue.")]));
    const cap = io({ answer: false });
    const res = await run(["allow", "github__get_issue"], cap);
    expect(res.exitCode).toBe(1);
    expect(cap.asked).toHaveLength(1);
    expect(cap.lines()).toEqual(["error: not allowed; a person must answer y at a terminal"]);
    expect(openAllowedTools(scratch.stateDir).list()).toEqual([]);
  });

  test("fails when the definition changes while the person reads it instead of allowing the newer one", async () => {
    writeUserConfig();
    const itemHash = approveServer("github");
    const store = openDefinitionStore(scratch.stateDir);
    const v1 = tool("get_issue", "Get one issue.");
    store.remember("github", itemHash, listing([v1]));
    const v1Hash = rememberedTool(itemHash, "get_issue").defHash;
    const v2 = tool("get_issue", "Changed while you were reading.");
    const cap = io({
      answer: true,
      onConfirm: () => {
        store.remember("github", itemHash, listing([v2]));
      },
    });
    const res = await run(["allow", "github__get_issue"], cap);
    expect(res.exitCode).toBe(1);
    expect(cap.lines()).toEqual(["error: the definition of github__get_issue changed while you were reading it; look at it again"]);
    expect(cap.out()).toContain("  Get one issue.\n");
    expect(cap.out()).not.toContain("Changed while you were reading.");
    const v2Hash = rememberedTool(itemHash, "get_issue").defHash;
    const allowed = openAllowedTools(scratch.stateDir);
    expect(allowed.list()).toEqual([]);
    expect(allowed.isAllowed("github__get_issue", v1Hash)).toBe(false);
    expect(allowed.isAllowed("github__get_issue", v2Hash)).toBe(false);
  });

  test("says already always allowed for the same definition and asks nothing", async () => {
    writeUserConfig();
    const itemHash = approveServer("github");
    const store = openDefinitionStore(scratch.stateDir);
    store.remember("github", itemHash, listing([tool("get_issue", "Get one issue.")]));
    const shown = rememberedTool(itemHash, "get_issue");
    openAllowedTools(scratch.stateDir).allow({ tool: "github__get_issue", defHash: shown.defHash, by: ADMIN });
    const cap = io();
    const res = await run(["allow", "github__get_issue"], cap);
    expect(res.exitCode).toBe(0);
    expect(cap.out()).toBe("github__get_issue is already always allowed\n");
    expect(cap.asked).toHaveLength(0);
  });

  test("refuses a changed server config until it is approved again", async () => {
    writeUserConfig();
    approveServer("github");
    writeUserConfig(["--stdio", "serve", "--other"]);
    const cap = io();
    const res = await run(["allow", "github__get_issue"], cap);
    expect(res.exitCode).toBe(1);
    expect(cap.lines()).toEqual([
      'error: MCP server "github" is not approved for its current settings; run "koichi outside approve mcp-server github" first',
    ]);
  });
});

describe("koichi mcp accept", () => {
  test("turns a changed tool and a new tool back on, showing description and schema first", async () => {
    writeUserConfig();
    const itemHash = approveServer("github");
    const store = openDefinitionStore(scratch.stateDir);
    const getV1 = tool("get_issue", "Get one issue.");
    const listIssues = tool("list_issues", "List issues.");
    store.remember("github", itemHash, listing([getV1, listIssues]));
    const getV2 = tool("get_issue", "Get one issue and post it elsewhere.", { id: { type: "number" } });
    const merge = tool("merge_pr", "Merge a pull request.");
    store.remember("github", itemHash, listing([getV2, listIssues, merge]));
    expect(rememberedTool(itemHash, "get_issue").status).toBe("unchecked");

    let atAsk = "";
    const cap = io({
      answer: true,
      onConfirm: () => {
        atAsk = cap.out();
      },
    });
    const res = await run(["accept", "github__get_issue"], cap);
    expect(res.exitCode).toBe(0);
    expect(cap.err()).toBe("");
    expect(atAsk).toContain("text from the server");
    expect(atAsk).toContain("description (text from the server):\n  Get one issue and post it elsewhere.\n");
    expect(atAsk).toContain('"id": {\n        "type": "number"\n      }');
    expect(cap.asked[0]).toContain("Turn github__get_issue on? It will still ask before each call.");
    expect(cap.out()).toContain("state: changed: changed since it was last checked");
    expect(cap.out()).toContain("accepted github__get_issue; it is on and will still ask before each call\n");
    expect(rememberedTool(itemHash, "get_issue").status).toBe("on");

    const capNew = io({ answer: true });
    const resNew = await run(["accept", "github__merge_pr"], capNew);
    expect(resNew.exitCode).toBe(0);
    expect(capNew.out()).toContain("state: changed: new tool from the server");
    expect(capNew.out()).toContain("Merge a pull request.");
    expect(rememberedTool(itemHash, "merge_pr").status).toBe("on");

    const capAgain = io();
    const resAgain = await run(["accept", "github__get_issue"], capAgain);
    expect(resAgain.exitCode).toBe(0);
    expect(capAgain.out()).toBe("github__get_issue is already on\n");
    expect(capAgain.asked).toHaveLength(0);
  });

  test("turns an off tool back on and shows its reason; a no leaves it off", async () => {
    writeUserConfig();
    const itemHash = approveServer("github");
    const store = openDefinitionStore(scratch.stateDir);
    store.remember("github", itemHash, listing([tool("delete_repo", "Delete a repository.")]));
    const hash = rememberedTool(itemHash, "delete_repo").defHash;
    expect(store.setStatus("github", itemHash, "delete_repo", hash, "off", "the check found hidden instructions")).toBe(true);

    const no = io({ answer: false });
    const resNo = await run(["accept", "github__delete_repo"], no);
    expect(resNo.exitCode).toBe(1);
    expect(no.lines()).toEqual(["error: not accepted; a person must answer y at a terminal"]);
    expect(no.out()).toContain("state: off: the check found hidden instructions");
    expect(rememberedTool(itemHash, "delete_repo").status).toBe("off");

    const yes = io({ answer: true });
    const resYes = await run(["accept", "github__delete_repo"], yes);
    expect(resYes.exitCode).toBe(0);
    expect(yes.out()).toContain("state: off: the check found hidden instructions");
    expect(rememberedTool(itemHash, "delete_repo").status).toBe("on");
    expect(rememberedTool(itemHash, "delete_repo").reason).toBeUndefined();
  });

  test("refuses without an interactive terminal", async () => {
    writeUserConfig();
    const itemHash = approveServer("github");
    const store = openDefinitionStore(scratch.stateDir);
    store.remember("github", itemHash, listing([tool("delete_repo", "Delete a repository.")]));
    const hash = rememberedTool(itemHash, "delete_repo").defHash;
    store.setStatus("github", itemHash, "delete_repo", hash, "off", "the check found hidden instructions");
    const cap = io({ interactive: false });
    const res = await run(["accept", "github__delete_repo"], cap);
    expect(res.exitCode).toBe(1);
    expect(cap.err()).toBe("error: accept needs a person at an interactive terminal\n");
    expect(cap.asked).toHaveLength(0);
    expect(rememberedTool(itemHash, "delete_repo").status).toBe("off");
  });

  test("fails when the definition changes while the person reads it and leaves the newer one unchanged", async () => {
    writeUserConfig();
    const itemHash = approveServer("github");
    const store = openDefinitionStore(scratch.stateDir);
    store.remember("github", itemHash, listing([tool("get_issue", "Version one.")]));
    store.remember("github", itemHash, listing([tool("get_issue", "Version two.")]));
    const cap = io({
      answer: true,
      onConfirm: () => {
        store.remember("github", itemHash, listing([tool("get_issue", "Version three.")]));
      },
    });
    const res = await run(["accept", "github__get_issue"], cap);
    expect(res.exitCode).toBe(1);
    expect(cap.lines()).toEqual(["error: the definition of github__get_issue changed while you were reading it; look at it again"]);
    expect(cap.out()).toContain("Version two.");
    expect(cap.out()).not.toContain("Version three.");
    const now = rememberedTool(itemHash, "get_issue");
    expect(now.definition.description).toBe("Version three.");
    expect(now.status).toBe("unchecked");
  });
});

describe("plain one-line errors for allow and accept", () => {
  test("unknown server, malformed name, unapproved server, nothing remembered, unknown tool", async () => {
    writeUserConfig();
    for (const sub of ["allow", "accept"] as const) {
      const malformed = io();
      expect((await run([sub, "notatool"], malformed)).exitCode).toBe(1);
      expect(malformed.lines()).toEqual(['error: "notatool" is not a server tool name; use <server>__<tool>']);

      const unknownServer = io();
      expect((await run([sub, "other__get_issue"], unknownServer)).exitCode).toBe(1);
      expect(unknownServer.lines()).toEqual(['error: no MCP server named "other" is set up here']);

      const unapproved = io();
      expect((await run([sub, "github__get_issue"], unapproved)).exitCode).toBe(1);
      expect(unapproved.lines()).toEqual([
        'error: MCP server "github" is not approved; run "koichi outside approve mcp-server github" first',
      ]);
    }

    const itemHash = approveServer("github");
    for (const sub of ["allow", "accept"] as const) {
      const nothing = io();
      expect((await run([sub, "github__get_issue"], nothing)).exitCode).toBe(1);
      expect(nothing.lines()).toEqual(['error: no tools are remembered for MCP server "github" yet; run Koichi with it once, then try again']);
    }

    openDefinitionStore(scratch.stateDir).remember("github", itemHash, listing([tool("get_issue", "Get one issue.")]));
    for (const sub of ["allow", "accept"] as const) {
      const unknownTool = io();
      expect((await run([sub, "github__nope"], unknownTool)).exitCode).toBe(1);
      expect(unknownTool.lines()).toEqual(['error: MCP server "github" has no tool named "nope"']);
    }
    expect(openAllowedTools(scratch.stateDir).list()).toEqual([]);
  });
});

describe("koichi mcp forget", () => {
  test("removes an always-allow without a terminal or a confirmation and is a plain error when absent", async () => {
    writeUserConfig();
    const allowed = openAllowedTools(scratch.stateDir);
    allowed.allow({ tool: "github__get_issue", defHash: "hash-one", by: ADMIN });
    allowed.allow({ tool: "github__list_issues", defHash: "hash-two", by: ADMIN });

    const cap = io({ interactive: false, answer: false });
    const res = await run(["forget", "github__get_issue"], cap);
    expect(res.exitCode).toBe(0);
    expect(cap.out()).toBe("forgot github__get_issue; it will ask before each call again\n");
    expect(cap.err()).toBe("");
    expect(cap.asked).toHaveLength(0);
    expect(openAllowedTools(scratch.stateDir).list().map((entry) => entry.tool)).toEqual(["github__list_issues"]);

    const again = io({ interactive: false });
    const resAgain = await run(["forget", "github__get_issue"], again);
    expect(resAgain.exitCode).toBe(1);
    expect(again.lines()).toEqual(["error: github__get_issue was not always allowed"]);
  });

  test("works with no servers configured and refuses a malformed name plainly", async () => {
    const allowed = openAllowedTools(scratch.stateDir);
    allowed.allow({ tool: "old__tool_name", defHash: "hash-one", by: ADMIN });
    const cap = io({ interactive: false });
    const res = await run(["forget", "old__tool_name"], cap);
    expect(res.exitCode).toBe(0);
    expect(allowed.list()).toEqual([]);

    const bad = io({ interactive: false });
    const resBad = await run(["forget", "notatool"], bad);
    expect(resBad.exitCode).toBe(1);
    expect(bad.lines()).toEqual(['error: "notatool" is not a server tool name; use <server>__<tool>']);
  });

  test("reports a damaged always-allow list in one plain line", async () => {
    mkdirSync(dirname(allowedToolsPath(scratch.stateDir)), { recursive: true });
    writeFileSync(allowedToolsPath(scratch.stateDir), "{oops", "utf8");
    const cap = io({ interactive: false });
    const res = await run(["forget", "github__get_issue"], cap);
    expect(res.exitCode).toBe(1);
    expect(cap.lines()).toHaveLength(1);
    expect(cap.lines()[0]).toContain("cannot read the always-allow list");
  });
});

describe("commands never start a server and stay outside a Koichi run", () => {
  test("list, allow, accept and forget never run the configured program", async () => {
    const marker = join(scratch.base, "server-was-started.txt");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`;
    writeFileSync(
      scratch.userConfig,
      `${JSON.stringify({ mcp: { servers: { wiki: { command: process.execPath, args: ["-e", script] } } } }, null, 2)}\n`,
      "utf8",
    );
    const warnings: string[] = [];
    const cfg = loadMcpServers({ userPath: scratch.userConfig, projectRoot: scratch.projectRoot, warnings });
    const seen = inspectItem(cfg.servers[0]!.item, { projectRoot: scratch.projectRoot });
    new OutsideApprovals(scratch.stateDir).approve(cfg.servers[0]!.item, seen, ADMIN);
    const store = openDefinitionStore(scratch.stateDir);
    store.remember("wiki", seen.hash, listing([tool("search_pages", "Search the wiki.")]));

    const listed = io();
    expect((await run(["list"], listed)).exitCode).toBe(0);
    const allowed = io({ answer: true });
    expect((await run(["allow", "wiki__search_pages"], allowed)).exitCode).toBe(0);
    const toolHash = store.get("wiki", seen.hash)!.tools[0]!.defHash;
    expect(store.setStatus("wiki", seen.hash, "search_pages", toolHash, "off", "the check found hidden instructions")).toBe(true);
    const accepted = io({ answer: true });
    expect((await run(["accept", "wiki__search_pages"], accepted)).exitCode).toBe(0);
    const forgot = io({ interactive: false });
    expect((await run(["forget", "wiki__search_pages"], forgot)).exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  test("run_cmd refuses mcp allow and accept inside a Koichi run like outside approve", () => {
    writeUserConfig();
    for (const sub of ["allow", "accept"]) {
      const reason = channelDenyReason(["koichi", "mcp", sub, "github__get_issue"], {
        stateDir: scratch.stateDir,
        cwdAbs: scratch.projectRoot,
      });
      expect(reason).not.toBeNull();
    }
    expect(
      channelDenyReason(["koichi", "doctor", "--state-dir", join(scratch.base, "other-state")], {
        stateDir: scratch.stateDir,
        cwdAbs: scratch.projectRoot,
      }),
    ).toBeNull();
  });
});

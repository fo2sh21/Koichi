import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { check } from "../src/gateway/chain.ts";
import { classifyGh, ghTool, type GhResult } from "../src/tools/gh.ts";
import { createRegistry } from "../src/tools/registry.ts";

const EXE = process.platform === "win32" ? ".exe" : "";
const dirs: string[] = [];
let root = "";
let outside = "";
let bin = "";
let savedPath: string | undefined;

const registry = createRegistry([ghTool]);

beforeAll(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-gh-tool-")));
  dirs.push(base);
  root = join(base, "proj");
  outside = join(base, "outside");
  bin = join(base, "bin");
  mkdirSync(join(root, "sub"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(bin, { recursive: true });

  const ghScriptContent = [
    'if (process.argv.includes("--sleep")) {',
    "  setTimeout(() => {}, 10000);",
    '} else if (process.argv.includes("--long")) {',
    '  for (let i = 0; i < 20000; i++) console.log(i === 14000 ? "error: LATE_GH_FAILURE" : "plain log line ".repeat(6));',
    "} else {",
    '  const secret = ["ghp", "1234567890abcdefghijklmnop"].join("_");',
    "  process.stdout.write(JSON.stringify({",
    "    argv: process.argv.slice(2),",
    "    cwd: process.cwd(),",
    "    promptDisabled: process.env.GH_PROMPT_DISABLED ?? null,",
    "    secret,",
    '  }) + "\\n");',
    "}",
  ].join("\n");

  if (process.platform === "win32") {
    const ghScript = join(bin, "gh.mjs");
    writeFileSync(ghScript, ghScriptContent);
    writeFileSync(join(bin, "gh.cmd"), `@"${ghScript}" %*\r\n`);
    const nodeLink = join(bin, `node${EXE}`);
    try {
      linkSync(process.execPath, nodeLink);
    } catch {
      copyFileSync(process.execPath, nodeLink);
    }
  } else {
    const ghBin = join(bin, "gh");
    writeFileSync(ghBin, `#!${process.execPath}\n${ghScriptContent}\n`);
    chmodSync(ghBin, 0o755);
  }

  savedPath = process.env.PATH;
  process.env.PATH = [bin, savedPath ?? ""].join(delimiter);
});

afterAll(() => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("gh tool classification", () => {
  test("maps read subcommands to network_call with readOnly: false", () => {
    const cases: Array<{ args: string[]; grantKey: string }> = [
      { args: ["pr", "list"], grantKey: "gh:pr list" },
      { args: ["pr", "view", "1"], grantKey: "gh:pr view" },
      { args: ["pr", "status"], grantKey: "gh:pr status" },
      { args: ["pr", "diff", "42"], grantKey: "gh:pr diff" },
      { args: ["pr", "checks", "42"], grantKey: "gh:pr checks" },
      { args: ["issue", "list"], grantKey: "gh:issue list" },
      { args: ["issue", "view", "2"], grantKey: "gh:issue view" },
      { args: ["issue", "status"], grantKey: "gh:issue status" },
      { args: ["repo", "list"], grantKey: "gh:repo list" },
      { args: ["repo", "view", "o/r"], grantKey: "gh:repo view" },
      { args: ["run", "list"], grantKey: "gh:run list" },
      { args: ["run", "view", "9"], grantKey: "gh:run view" },
      { args: ["workflow", "list"], grantKey: "gh:workflow list" },
      { args: ["workflow", "view", "ci.yml"], grantKey: "gh:workflow view" },
      { args: ["release", "list"], grantKey: "gh:release list" },
      { args: ["release", "view", "v1.0.0"], grantKey: "gh:release view" },
      { args: ["search", "prs", "fix"], grantKey: "gh:search prs" },
      { args: ["search", "code", "needle"], grantKey: "gh:search code" },
      { args: ["auth", "status"], grantKey: "gh:auth status" },
      { args: ["status"], grantKey: "gh:status" },
      { args: ["api", "repos/o/r"], grantKey: "gh:api repos/o/r" },
      { args: ["api", "-X", "GET", "repos/o/r"], grantKey: "gh:api repos/o/r" },
      { args: ["api", "--method=HEAD", "repos/o/r"], grantKey: "gh:api repos/o/r" },
    ];
    for (const c of cases) {
      expect(classifyGh(c.args)).toEqual({
        effectClass: "network_call",
        readOnly: false,
        grantKey: c.grantKey,
        outsideWrite: false,
        runsProjectCode: false,
      });
    }
  });

  test("maps write, mutating api, unknown, and help/version subcommands to external_service with readOnly: false", () => {
    const cases: Array<{ args: string[]; grantKey: string }> = [
      { args: ["pr", "create", "--title", "hi"], grantKey: "gh:pr create" },
      { args: ["pr", "merge", "1"], grantKey: "gh:pr merge" },
      { args: ["issue", "comment", "2", "--body", "ok"], grantKey: "gh:issue comment" },
      { args: ["repo", "delete", "o/r"], grantKey: "gh:repo delete" },
      { args: ["release", "create", "v1"], grantKey: "gh:release create" },
      { args: ["api", "-X", "POST", "repos/o/r"], grantKey: "gh:api repos/o/r" },
      { args: ["api", "--method=PATCH", "repos/o/r"], grantKey: "gh:api repos/o/r" },
      { args: ["api", "-f", "body=hi", "repos/o/r"], grantKey: "gh:api repos/o/r" },
      { args: ["api", "--raw-field=body=hi", "repos/o/r"], grantKey: "gh:api repos/o/r" },
      { args: ["api", "-F", "a=1", "repos/o/r"], grantKey: "gh:api repos/o/r" },
      { args: ["api", "--field", "a=1", "repos/o/r"], grantKey: "gh:api repos/o/r" },
      { args: ["api", "--input", "body.json", "repos/o/r"], grantKey: "gh:api repos/o/r" },
      { args: ["unknown-sub", "cmd"], grantKey: "gh:unknown-sub cmd" },
      { args: ["--help"], grantKey: "gh" },
      { args: ["--version"], grantKey: "gh" },
    ];
    for (const c of cases) {
      expect(classifyGh(c.args)).toEqual({
        effectClass: "external_service",
        readOnly: false,
        grantKey: c.grantKey,
        outsideWrite: false,
        runsProjectCode: false,
      });
    }
  });
});

describe("gh tool gateway and metadata", () => {
  test("marks output as tainted and uses network tier", () => {
    expect(ghTool.taintsOutput).toBe(true);
    expect(ghTool.tier).toBe("network");
  });

  test("asks in default build mode for both read and write gh calls (no webGet bypass)", () => {
    const readV = check("gh", { args: ["pr", "list"] }, { mode: "build", projectRoot: root, registry });
    expect(readV.verdict).toBe("ask");
    expect(readV.askScope).toBe("always_ask_class");
    expect(readV.effectiveEffectClass).toBe("network_call");
    expect(readV.classification?.readOnly).toBe(false);

    const writeV = check("gh", { args: ["pr", "create"] }, { mode: "build", projectRoot: root, registry });
    expect(writeV.verdict).toBe("ask");
    expect(writeV.askScope).toBe("always_ask_class");
    expect(writeV.effectiveEffectClass).toBe("external_service");
    expect(writeV.classification?.readOnly).toBe(false);
  });

  test("denies in plan mode and allows under allow-all", () => {
    const planRead = check("gh", { args: ["pr", "view", "1"] }, { mode: "plan", projectRoot: root, registry });
    expect(planRead.verdict).toBe("deny");

    const planWrite = check("gh", { args: ["issue", "close", "2"] }, { mode: "plan", projectRoot: root, registry });
    expect(planWrite.verdict).toBe("deny");

    const allowAllRead = check(
      "gh",
      { args: ["api", "repos/o/r"] },
      { mode: "build", projectRoot: root, registry, alwaysAllow: true, outsideRootPolicy: { allowedRoots: [] } },
    );
    expect(allowAllRead.verdict).toBe("allow");
    expect(allowAllRead.autoApprovedBy).toBe("allow-all");

    const allowAllWrite = check(
      "gh",
      { args: ["pr", "merge", "1"] },
      { mode: "build", projectRoot: root, registry, alwaysAllow: true, outsideRootPolicy: { allowedRoots: [] } },
    );
    expect(allowAllWrite.verdict).toBe("allow");
    expect(allowAllWrite.autoApprovedBy).toBe("allow-all");
  });

  test("denies cwd escaping projectRoot", () => {
    const escaped = check("gh", { args: ["pr", "list"], cwd: "../outside" }, { mode: "build", projectRoot: root, registry });
    expect(escaped.verdict).toBe("deny");
    expect(escaped.reason).toContain("escapes");

    const absEscaped = check("gh", { args: ["pr", "list"], cwd: outside }, { mode: "build", projectRoot: root, registry });
    expect(absEscaped.verdict).toBe("deny");
    expect(absEscaped.reason).toContain("escapes");

    expect(ghTool.validate({ args: ["pr", "list"], cwd: "../outside" }, root)).toContain("escapes");
  });
});

describe("gh tool execution", () => {
  test("runs fake gh without shell, sets GH_PROMPT_DISABLED=1, and scrubs secrets", async () => {
    const res = (await ghTool.run({ args: ["pr", "view", "1", "--json", "title"], cwd: "sub" }, { projectRoot: root })) as GhResult;
    expect(res.exitCode).toBe(0);
    expect(res.truncated).toBe(false);
    expect(res.timedOut).toBeUndefined();
    expect(res.output).not.toContain("1234567890abcdefghijklmnop");
    expect(res.output).toContain("[REDACTED:VALUE]");

    const parsed = JSON.parse(res.output.trim()) as {
      argv: string[];
      cwd: string;
      promptDisabled: string | null;
      secret: string;
    };
    expect(parsed.argv).toEqual(["pr", "view", "1", "--json", "title"]);
    expect(parsed.cwd).toBe(scrubStringWithFlag(join(root, "sub")).out);
    expect(parsed.promptDisabled).toBe("1");
    expect(parsed.secret).toBe("[REDACTED:VALUE]");
  });

  test("enforces timeoutSeconds with killProcessTree", async () => {
    const res = (await ghTool.run({ args: ["pr", "list", "--sleep"], timeoutSeconds: 1 }, { projectRoot: root })) as GhResult;
    expect(res.exitCode).toBeNull();
    expect(res.timedOut).toBe(true);
  });

  test("an error past the first 1 MB is kept", async () => {
    const res = (await ghTool.run({ args: ["pr", "list", "--long"] }, { projectRoot: root })) as GhResult;
    expect(res.exitCode).toBe(0);
    expect(res.truncated).toBe(true);
    expect(res.output).toContain("error: LATE_GH_FAILURE");
  });
});

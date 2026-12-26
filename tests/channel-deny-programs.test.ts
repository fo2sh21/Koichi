import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src", "runtime", "cli.ts");
const made: string[] = [];

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-chprog-")));
  made.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const otherDir = join(base, "other");
  mkdirSync(root);
  mkdirSync(stateDir);
  mkdirSync(otherDir);
  return { root, stateDir, otherDir };
}

function denyOf(command: string, stateDir: string, cwdAbs: string): string | null {
  const parsed = parseCommand(command);
  if (!parsed.ok) return `unparseable:${parsed.reason}`;
  return channelDenyReason(parsed.chain.stages[0]!.argv, { stateDir, cwdAbs });
}

describe("channel-deny program and script recognition", () => {
  test("denies relative cli.ts, runner cwd flags, trailing dots/spaces, and runner prefixes", () => {
    const { root, stateDir } = scratch();
    const cases: Array<{ label: string; command: string; cwd: string }> = [
      { label: "cwd src/runtime bun cli.ts", command: "bun cli.ts outside approve mcp-server docs", cwd: join(REPO, "src", "runtime") },
      { label: "cwd src bun runtime/cli.ts", command: "bun runtime/cli.ts outside approve mcp-server docs", cwd: join(REPO, "src") },
      { label: "bun --cwd src/runtime cli.ts", command: `bun --cwd ${join(REPO, "src", "runtime")} cli.ts outside approve mcp-server docs`, cwd: root },
      { label: "bun --cwd=src/runtime cli.ts", command: `bun --cwd=${join(REPO, "src", "runtime")} cli.ts outside approve mcp-server docs`, cwd: root },
      { label: "pnpm --dir src/runtime tsx cli.ts", command: `pnpm --dir ${join(REPO, "src", "runtime")} exec tsx cli.ts outside approve`, cwd: root },
      { label: "yarn -C src/runtime cli.ts", command: `yarn -C ${join(REPO, "src", "runtime")} cli.ts outside approve`, cwd: root },
      { label: "cli.ts trailing dot", command: `bun ${CLI}. outside approve mcp-server docs`, cwd: root },
      { label: "cli.ts trailing space", command: `bun "${CLI} " outside approve mcp-server docs`, cwd: root },
      { label: "koichi.exe trailing dot", command: "koichi.exe. outside approve mcp-server docs", cwd: root },
      { label: "koichi trailing dot", command: "koichi. outside approve mcp-server docs", cwd: root },
      { label: "npx tsx cli.ts", command: `npx tsx ${CLI} outside approve mcp-server docs`, cwd: root },
      { label: "tsx cli.ts", command: `tsx ${CLI} outside approve mcp-server docs`, cwd: root },
      { label: "ts-node cli.ts", command: `ts-node ${CLI} outside approve mcp-server docs`, cwd: root },
      { label: "bun run -- koichi", command: "bun run -- koichi outside approve mcp-server docs", cwd: root },
      { label: "bunx koichi", command: "bunx koichi outside approve mcp-server docs", cwd: root },
      { label: "npx koichi", command: "npx koichi outside approve mcp-server docs", cwd: root },
      { label: "pnpm exec koichi", command: "pnpm exec koichi outside approve mcp-server docs", cwd: root },
      { label: "yarn koichi", command: "yarn koichi outside approve mcp-server docs", cwd: root },
      { label: "bun run bin/koichi.ts", command: `bun run ${join(REPO, "bin", "koichi.ts")} outside approve`, cwd: root },
    ];
    const missed = cases.filter((c) => denyOf(c.command, stateDir, c.cwd) === null).map((c) => c.label);
    expect(missed).toEqual([]);
  });

  test("keeps legitimate commands and alternate --state-dir invocations allowed", () => {
    const { root, stateDir, otherDir } = scratch();
    const allowed = [
      "grep koichi README.md",
      "git log -- src/runtime/cli.ts",
      "cat src/runtime/cli.ts",
      "bun test ./tests/cli.test.ts",
      "bun test ./tests/koichi.ts",
      'git commit -m "koichi outside"',
      `koichi doctor --state-dir ${otherDir}`,
      `bun src/runtime/cli.ts doctor --state-dir=${otherDir}`,
      `bunx koichi doctor --state-dir ${otherDir}`,
      `yarn koichi doctor --state-dir ${otherDir}`,
      `npx tsx ${CLI} doctor --state-dir=${otherDir}`,
      "bun run test",
      "bun src/other/cli.ts",
    ];
    const denied = allowed.filter((cmd) => denyOf(cmd, stateDir, root) !== null);
    expect(denied).toEqual([]);
  });

  test("reads --state-dir anywhere after inline code, but only when the code flag comes first", () => {
    const { root, stateDir, otherDir } = scratch();
    expect(denyOf(`bun -e "1" --state-dir ${otherDir} src/runtime/cli.ts`, stateDir, root)).toBeNull();
    expect(denyOf(`deno eval "1" --state-dir ${otherDir} src/runtime/cli.ts`, stateDir, root)).toBeNull();
    expect(denyOf(`bun -e "1" --state-dir ${stateDir} src/runtime/cli.ts`, stateDir, root)).not.toBeNull();
    expect(denyOf(`bun --env-file -e --state-dir ${otherDir} src/runtime/cli.ts`, stateDir, root)).not.toBeNull();
  });

  test("ignores --state-dir before the script/program token and requires -- for npm", () => {
    const { root, stateDir, otherDir } = scratch();
    const rtCwd = join(REPO, "src", "runtime");
    const denied: Array<{ label: string; command: string; cwd: string }> = [
      { label: "bun --state-dir=X cli.ts", command: `bun --state-dir=${otherDir} cli.ts`, cwd: rtCwd },
      { label: "bun --state-dir=X src/runtime/cli.ts", command: `bun --state-dir=${otherDir} src/runtime/cli.ts clients list`, cwd: root },
      { label: "bun run --state-dir=X cli.ts", command: `bun run --state-dir=${otherDir} cli.ts`, cwd: rtCwd },
      { label: "node --state-dir=X cli.ts", command: `node --state-dir=${otherDir} cli.ts`, cwd: rtCwd },
      { label: "npx --state-dir=X koichi", command: `npx --state-dir=${otherDir} koichi`, cwd: root },
      { label: "yarn --state-dir=X koichi", command: `yarn --state-dir=${otherDir} koichi`, cwd: root },
      { label: "npm exec koichi --state-dir=X", command: `npm exec koichi --state-dir=${otherDir}`, cwd: root },
      { label: "npm run x --state-dir=X koichi", command: `npm run x --state-dir=${otherDir} koichi`, cwd: root },
      { label: "npm exec --state-dir=X -- koichi", command: `npm exec --state-dir=${otherDir} -- koichi`, cwd: root },
      { label: "npm exec koichi -- --state-dir=live", command: `npm exec koichi -- --state-dir=${stateDir}`, cwd: root },
    ];
    const missed = denied.filter((c) => denyOf(c.command, stateDir, c.cwd) === null).map((c) => c.label);
    expect(missed).toEqual([]);

    expect(denyOf(`bun src/runtime/cli.ts doctor --state-dir=${otherDir}`, stateDir, root)).toBeNull();
    expect(denyOf(`npm exec -- koichi doctor --state-dir=${otherDir}`, stateDir, root)).toBeNull();
    expect(denyOf(`npm exec koichi -- --state-dir=${otherDir}`, stateDir, root)).toBeNull();
  });
});

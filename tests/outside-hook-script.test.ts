import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/core/state-dir.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

let base: string;
let approvals: OutsideApprovals;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-hook-script-")));
  approvals = new OutsideApprovals(join(base, "state"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

let n = 0;
function file(content: string | Buffer, name = `script-${++n}.js`): string {
  const path = join(base, name);
  writeFileSync(path, content);
  return path;
}

function scriptItem(path: string, extra: Record<string, unknown> = {}) {
  return outsideItem("hook", "auto", { job: "auto-approve", script: path, ...extra }, { layer: "user", definedIn: "user-config.json" });
}

describe("existing outside item hashes", () => {
  test("stay at their values from before scripts were added", () => {
    const skills = join(base, "skill-files");
    mkdirSync(skills, { recursive: true });
    writeFileSync(join(skills, "run.txt"), "hello\n");
    const expected = [
      ["hook", { command: "node" }, "d86ca4b98258f63ecfe82963b36e71bcbb47a76c07fa7e945bce72411606af18"],
      ["mcp-server", { command: "node" }, "9c91d6af02a317bd469f0b1838667bb5c4aeb154e2327c57c18021ec850139ee"],
      ["skill", { folder: skills }, "2c16883298042385bfa10831aeb605283fad4897b4ca28a75f3e5836f8e1de12"],
      ["guide", { command: "node" }, "b566d95d28b0defe8bbb9ea3ce430ddec8b3e381e77d36e0da9df9cde1ce6901"],
    ] as const;
    for (const [kind, raw, hash] of expected) {
      const item = outsideItem(kind, "fixed", raw, { layer: "user", definedIn: "user-config.json" });
      expect(inspectItem(item, { projectRoot: base }).hash).toBe(hash);
    }
  });
});

describe("a hook script item", () => {
  test("is allowed only for your own hook with the auto-approve job", () => {
    const path = file("export function decide() { return true; }\n");
    const item = outsideItem(
      "hook",
      "auto",
      { job: "auto-approve", script: path, tools: ["run_cmd"] },
      { layer: "user", definedIn: "user-config.json" },
    );
    expect(item.run).toEqual({ type: "script", path });
    expect(item.settings).toEqual({ job: "auto-approve", tools: ["run_cmd"] });
    for (const kind of ["mcp-server", "skill", "guide"] as const) {
      expect(() => outsideItem(kind, "x", { job: "auto-approve", script: path }, { layer: "user", definedIn: "c" })).toThrow("only a hook");
    }
    for (const layer of ["project", "local"] as const) {
      expect(() =>
        outsideItem("hook", "x", { job: "notify", script: path }, { layer, definedIn: "c", projectRoot: base }),
      ).toThrow("only your own hook");
      expect(() =>
        outsideItem("hook", "x", { job: "auto-approve", script: path }, { layer, definedIn: "c", projectRoot: base }),
      ).toThrow("auto-approve");
    }
    for (const job of ["notify", "bodyguard", "janitor", "Auto-Approve", " auto-approve ", undefined, 1]) {
      expect(() => outsideItem("hook", "x", { job, script: path }, { layer: "user", definedIn: "c" })).toThrow("auto-approve");
    }
  });

  test("uses the script alone and needs text for it", () => {
    const path = file("export function decide() { return true; }\n");
    const others = {
      command: "node",
      args: [],
      env: { A: "1" },
      url: "https://example.test/hook",
      folder: base,
      headers: { A: "1" },
    };
    for (const [key, value] of Object.entries(others)) {
      expect(() =>
        outsideItem("hook", "x", { job: "auto-approve", script: path, [key]: value }, { layer: "user", definedIn: "c" }),
      ).toThrow(`not ${key}`);
    }
    for (const script of ["", "   ", null, 5, `${path}\0`]) {
      expect(() => outsideItem("hook", "x", { job: "auto-approve", script }, { layer: "user", definedIn: "c" })).toThrow("script must be text");
    }
    expect(() => outsideItem("hook", "x", { job: "auto-approve" }, { layer: "user", definedIn: "c" })).toThrow("needs exactly one of command, url or folder");
    expect(() => outsideItem("hook", "x", { job: "notify", url: "https://example.test/hook" }, { layer: "user", definedIn: "c" })).toThrow("only an MCP server");
    expect(() => outsideItem("hook", "x", { job: "notify", folder: base }, { layer: "user", definedIn: "c" })).toThrow("only a skill");
  });
});

describe("inspecting a script hook", () => {
  test("hashes the bytes once and returns the same text for the caller", () => {
    const text = "export function decide(event) {\n  return event.tool === 'run_cmd';\n}\n";
    const path = file(text);
    const seen = inspectItem(scriptItem(path), { projectRoot: base });
    expect(seen.scriptText).toBe(text);
    expect(seen.parts["script"]).toBe(sha256Hex(Buffer.from(text, "utf8")));
    expect(seen.pins).toEqual([`script ${seen.parts["script"]!.slice(0, 12)}`]);
    expect(seen.start).toBeUndefined();

    const changed = file("export function decide() { return false; }\n");
    const next = inspectItem(scriptItem(changed), { projectRoot: base });
    expect(next.hash).not.toBe(seen.hash);
    expect(next.codeHash).not.toBe(seen.codeHash);
    expect(next.scriptText).not.toBe(seen.scriptText);

    const jobChanged = inspectItem(scriptItem(path, { tools: ["run_cmd"] }), { projectRoot: base });
    expect(jobChanged.hash).not.toBe(seen.hash);

    rmSync(path);
    expect(seen.scriptText).toBe(text);
  });

  test("refuses missing, relative, linked, directory, oversized and non-UTF-8 files", () => {
    expect(() => inspectItem(scriptItem(join(base, "missing.js")), { projectRoot: base })).toThrow("was not found");
    expect(() => inspectItem(scriptItem("./relative.js"), { projectRoot: base })).toThrow("needs a full path");
    expect(() => inspectItem(scriptItem("relative.js"), { projectRoot: base })).toThrow("was not found");
    expect(() => inspectItem(scriptItem("~/relative.js"), { projectRoot: base })).toThrow("was not found");
    const folder = join(base, "script-dir");
    mkdirSync(folder, { recursive: true });
    expect(() => inspectItem(scriptItem(folder), { projectRoot: base })).toThrow("not a regular file");
    const big = file("a".repeat(64 * 1024 + 1), "big.js");
    expect(() => inspectItem(scriptItem(big), { projectRoot: base })).toThrow("larger than 64 KB");
    const exact = file("a".repeat(64 * 1024), "exact.js");
    expect(inspectItem(scriptItem(exact), { projectRoot: base }).scriptText).toHaveLength(64 * 1024);
    const bad = file(Buffer.from([0xff, 0xfe, 0xfd]), "bad.js");
    expect(() => inspectItem(scriptItem(bad), { projectRoot: base })).toThrow("not valid UTF-8");
    if (process.platform !== "win32") {
      const target = file("export function decide() { return true; }\n", "target.js");
      const link = join(base, "link.js");
      symlinkSync(target, link);
      expect(() => inspectItem(scriptItem(link), { projectRoot: base })).toThrow("is a link");
    }
  });
});

describe("the approval card for hooks", () => {
  const card = (item: ReturnType<typeof outsideItem>) => itemCard(item, approvals, { projectRoot: base }).lines;

  test("shows the job, when it runs, the tools and the time limit", () => {
    const command = outsideItem(
      "hook",
      "guard",
      { job: "bodyguard", command: "node", tools: ["run_cmd", "read_file"], timeoutSeconds: 15 },
      { layer: "user", definedIn: "user-config.json" },
    );
    expect(card(command)).toEqual(
      expect.arrayContaining([
        "Job: bodyguard",
        "When it runs: before a tool call",
        "Tools: run_cmd, read_file",
        "Time limit: 15 seconds",
        "Command: node",
      ]),
    );
    const notify = outsideItem("hook", "ping", { job: "notify", command: "node" }, { layer: "user", definedIn: "user-config.json" });
    expect(card(notify)).toEqual(
      expect.arrayContaining([
        "Job: notify",
        "When it runs: settled, failed, question",
        "Tools: none",
        "Time limit: 10 seconds",
      ]),
    );
    const janitor = outsideItem("hook", "tidy", { job: "janitor", command: "node", on: ["settled"] }, { layer: "user", definedIn: "user-config.json" });
    expect(card(janitor)).toEqual(
      expect.arrayContaining(["Job: janitor", "When it runs: settled", "Tools: none", "Time limit: 30 seconds"]),
    );
    const guard = outsideItem("hook", "every", { job: "bodyguard", command: "node" }, { layer: "user", definedIn: "user-config.json" });
    expect(card(guard)).toEqual(expect.arrayContaining(["Tools: every tool", "Time limit: 10 seconds"]));
  });

  test("shows a script's path and first lines, escaped like other card text", () => {
    const path = file("const first = '\u001b[31mred';\nconst second = 2;\nconst third = 3;\nconst fourth = 4;\n");
    const lines = card(scriptItem(path, { tools: ["run_cmd"] }));
    expect(lines).toEqual(
      expect.arrayContaining([
        "Job: auto-approve",
        "When it runs: before Koichi asks you about a tool call",
        "Tools: run_cmd",
        "Time limit: the sandbox's own limit",
        `Script: ${path}`,
        "Script line 1: const first = '\\u{1b}[31mred';",
        "Script line 2: const second = 2;",
        "Script line 3: const third = 3;",
      ]),
    );
    expect(lines.join("\n")).not.toContain("fourth");
    expect(lines.join("\n")).not.toContain("\u001b");
    expect(lines.some((line) => line.startsWith("Setting: job") || line.startsWith("Setting: tools"))).toBe(false);
  });

  test("a script that cannot run is shown as broken with its path", () => {
    const missing = join(base, "gone.js");
    const got = itemCard(scriptItem(missing), approvals, { projectRoot: base });
    expect(got.state).toBe("broken");
    expect(got.hash).toBeUndefined();
    expect(got.lines).toContain(`Script: ${missing}`);
    expect(got.lines.some((line) => line.includes("Cannot start: the script") && line.includes("was not found"))).toBe(true);
  });
});

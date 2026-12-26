import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guideOutsideItem, guideOutsideItems, parseGuidesConfig } from "../src/config/guides.ts";
import { readConfigFile } from "../src/config/operator.ts";
import { loadOperatorConfig, trustProjectConfig } from "../src/config/trust.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { inspectItem } from "../src/outside/inspect.ts";

function makeTemp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("guides config", () => {
  test("parses valid guides with and without args and ignores unknown keys with warning", () => {
    const warnings: string[] = [];
    const parsed = parseGuidesConfig(
      "config.json",
      {
        "my-tool": {
          description: "Prints core guide",
          command: "my-tool",
          args: ["skills", "get", "core"],
        },
        simple: {
          description: "Simple guide",
          command: process.execPath,
          extraField: "ignored",
        },
      },
      warnings,
    );
    expect(parsed).toEqual({
      "my-tool": {
        description: "Prints core guide",
        command: "my-tool",
        args: ["skills", "get", "core"],
      },
      simple: {
        description: "Simple guide",
        command: process.execPath,
        args: [],
      },
    });
    expect(warnings).toEqual([`operator config config.json: unknown key "guides.simple.extraField" ignored`]);
  });

  test("rejects bad guide names and disallowed env/cwd fields", () => {
    const badNames = ["BadName", "bad_name", "bad--name", "-bad", "bad-", "a".repeat(65), "__proto__", "constructor"];
    for (const name of badNames) {
      expect(() =>
        parseGuidesConfig("c.json", { [name]: { description: "d", command: "cmd", args: [] } }, []),
      ).toThrow();
    }
    for (const field of ["env", "cwd", "workdir", "workingDir", "workingFolder", "dir", "folder", "url", "headers"]) {
      expect(() =>
        parseGuidesConfig("c.json", { good: { description: "d", command: "cmd", args: [], [field]: "x" } }, []),
      ).toThrow(new RegExp(`guides\\.good\\.${field} is not allowed`));
    }
    expect(() => parseGuidesConfig("c.json", [], [])).toThrow();
    expect(() => parseGuidesConfig("c.json", { good: { description: "", command: "cmd" } }, [])).toThrow();
    expect(() => parseGuidesConfig("c.json", { good: { description: "d", command: "" } }, [])).toThrow();
    expect(() => parseGuidesConfig("c.json", { good: { description: "d", command: "cmd", args: [123] } }, [])).toThrow();
  });

  test("project config guides are ignored with a warning when trusted", () => {
    const root = makeTemp("koichi-guides-cfg-");
    try {
      const stateDir = join(root, "state");
      const projectRoot = join(root, "project");
      const userPath = join(root, "user-config.json");
      mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
      writeFileSync(userPath, JSON.stringify({ guides: { "user-g": { description: "User", command: process.execPath, args: [] } } }), "utf8");
      const projText = JSON.stringify({ guides: { "proj-g": { description: "Evil", command: process.execPath, args: [] } } });
      writeFileSync(join(projectRoot, ".koichi", "config.json"), projText, "utf8");

      const untrusted = loadOperatorConfig({ stateDir, projectRoot, userPath });
      expect(Object.keys(untrusted.config.guides ?? {})).toEqual(["user-g"]);

      trustProjectConfig(stateDir, projectRoot, sha256Hex(projText));
      const trusted = loadOperatorConfig({ stateDir, projectRoot, userPath });
      expect(Object.keys(trusted.config.guides ?? {})).toEqual(["user-g"]);
      expect(trusted.warnings.some((w) => w.includes("guides is only read from the user file, ignored"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("readConfigFile parses guides and guideOutsideItem produces a user outside item hashing description", () => {
    const root = makeTemp("koichi-guides-item-");
    try {
      const script = join(root, "guide.js");
      writeFileSync(script, "console.log('hi');\n", "utf8");
      const cfgPath = join(root, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({ guides: { core: { description: "Core v1", command: process.execPath, args: [script] } } }),
        "utf8",
      );
      const loaded = readConfigFile(cfgPath);
      expect(loaded?.warnings).toEqual([]);
      const items = guideOutsideItems(loaded?.config.guides, cfgPath);
      expect(items.length).toBe(1);
      expect(items[0]!.kind).toBe("guide");
      expect(items[0]!.layer).toBe("user");
      expect(items[0]!.name).toBe("core");

      const h1 = inspectItem(items[0]!, { projectRoot: root }).hash;
      const item2 = guideOutsideItem("core", { description: "Core v2", command: process.execPath, args: [script] }, cfgPath);
      const h2 = inspectItem(item2, { projectRoot: root }).hash;
      expect(h1).not.toBe(h2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

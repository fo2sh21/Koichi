import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC, localProfile, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { deriveValidate, type ToolContext, type ToolDef } from "../src/tools/contracts.ts";
import { boundedLevenshtein } from "../src/tools/edit-cascade.ts";
import { editFileTool, type EditFileOutput } from "../src/tools/edit_file.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-editcascade-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir, db: openLog(":memory:") };
}

const write = (root: string, name: string, content: string): string => {
  const abs = join(root, name);
  writeFileSync(abs, content);
  return abs;
};

const runEdit = (root: string, args: unknown, editPolicy?: ToolContext["editPolicy"]) =>
  editFileTool.run(args, editPolicy ? { projectRoot: root, editPolicy } : { projectRoot: root }) as Promise<EditFileOutput>;

function naiveLevenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i += 1) dp[i]![0] = i;
  for (let j = 0; j <= b.length; j += 1) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length]![b.length]!;
}

describe("edit_file cascade stage 3 (indentation-relative)", () => {
  test("matches an old_string re-indented by 4 spaces and preserves file indentation and blank lines", async () => {
    const { root } = setup("stage3-spaces");
    write(root, "box.ts", "class Box {\n        compute(x: number) {\n            const a = x + 1;\n\n            return a * 2;\n        }\n}\n");
    const out = await runEdit(
      root,
      {
        path: "box.ts",
        old_string: "    compute(x: number) {\n        const a = x + 1;\n\n        return a * 2;\n    }",
        new_string: "  compute(x: number) {\n      const a = x + 2;\n\n      return a * 3;\n  }",
      },
      "cascade",
    );
    expect(out.matchStage).toBe(3);
    expect(out.replacements).toBe(1);
    expect(readFileSync(join(root, "box.ts"), "utf8")).toBe(
      "class Box {\n        compute(x: number) {\n            const a = x + 2;\n\n            return a * 3;\n        }\n}\n",
    );
  });

  test("matches a tab-indented file when old_string uses 4 spaces or no base indent and keeps tabs", async () => {
    const { root } = setup("stage3-tabs");
    write(root, "tabs.ts", "function outer() {\n\tconst first = 1;\n\tconst second = 2;\n}\n");
    const out1 = await runEdit(
      root,
      { path: "tabs.ts", old_string: "    const first = 1;\n    const second = 2;", new_string: "    const first = 10;\n    const second = 20;" },
      "cascade",
    );
    expect(out1.matchStage).toBe(3);
    expect(readFileSync(join(root, "tabs.ts"), "utf8")).toBe("function outer() {\n\tconst first = 10;\n\tconst second = 20;\n}\n");

    write(root, "nested-tabs.ts", "function outer() {\n\tfunction inner() {\n\t\treturn 1;\n\t}\n}\n");
    const out2 = await runEdit(
      root,
      { path: "nested-tabs.ts", old_string: "function inner() {\n\treturn 1;\n}", new_string: "function inner() {\n\treturn 2;\n}" },
      "cascade",
    );
    expect(out2.matchStage).toBe(3);
    expect(readFileSync(join(root, "nested-tabs.ts"), "utf8")).toBe("function outer() {\n\tfunction inner() {\n\t\treturn 2;\n\t}\n}\n");
  });

  test("refuses non-unique stage 3 matches even when replace_all is true", async () => {
    const { root } = setup("stage3-multi");
    const content = "function a() {\n    const x = 1;\n    return x;\n}\nfunction b() {\n        const x = 1;\n        return x;\n}\n";
    write(root, "dup.ts", content);
    await expect(
      runEdit(root, { path: "dup.ts", old_string: "const x = 1;\nreturn x;", new_string: "const x = 2;\nreturn x;", replace_all: true }, "cascade"),
    ).rejects.toThrow("old_string matches 2 regions at stage 3; add more context");
    expect(readFileSync(join(root, "dup.ts"), "utf8")).toBe(content);
  });

  test("reports matchStage 1 and 2 for earlier stages", async () => {
    const { root } = setup("stages-1-2");
    write(root, "s1.txt", "alpha\nbeta\n");
    expect((await runEdit(root, { path: "s1.txt", old_string: "alpha", new_string: "ALPHA" }, "cascade")).matchStage).toBe(1);
    write(root, "s2.txt", "alpha   \r\nbeta\r\n");
    expect((await runEdit(root, { path: "s2.txt", old_string: "alpha\nbeta", new_string: "GAMMA" }, "cascade")).matchStage).toBe(2);
  });
});

describe("edit_file cascade stage 4 (fuzzy and unique)", () => {
  test("boundedLevenshtein matches naive DP across boundary cases", () => {
    const pairs: Array<[string, string]> = [
      ["", ""],
      ["abc", ""],
      ["", "abcd"],
      ["kitten", "sitting"],
      ["const value = computeTotal(items);", "const value = computTotal(items);"],
      ["prefix_middle_suffix", "prefix_other_suffix"],
      ["aaaaabbbbb", "aaaacccccc"],
      ["the_quick_brown_fox_jumps_over_forty_two_characters_easily_here", "the_quick_green_fox_leaps_over_forty_two_characters_easily_now"],
      ["café résumé naïve αβγδε", "cafe resume naive αβζδε"],
    ];
    for (const [a, b] of pairs) {
      const truth = naiveLevenshtein(a, b);
      for (let maxDist = 0; maxDist <= Math.max(a.length, b.length) + 1; maxDist += 1) {
        const got = boundedLevenshtein(a, b, maxDist);
        if (truth <= maxDist) expect(got).toBe(truth);
        else expect(got).toBeGreaterThan(maxDist);
      }
    }
  });

  test("matches a 5-line block with a one-character typo at stage 4 and re-indents new_string", async () => {
    const { root } = setup("stage4-typo");
    write(
      root,
      "handler.ts",
      [
        "export function handler(input: string) {",
        "    const normalized = input.trim().toLowerCase();",
        "    const segments = normalized.split('/');",
        "    const filtered = segments.filter((s) => s.length > 0);",
        "    const joined = filtered.join(':');",
        "    return joined;",
        "}",
        "",
      ].join("\n"),
    );
    const out = await runEdit(
      root,
      {
        path: "handler.ts",
        old_string: "const normalized = input.trim().toLowerCase();\nconst segments = normalized.split('/');\nconst filterd = segments.filter((s) => s.length > 0);\nconst joined = filtered.join(':');\nreturn joined;",
        new_string: "  const normalized = input.trim().toLowerCase();\n  const segments = normalized.split('/');\n  const filtered = segments.filter((s) => s.length > 1);\n  const joined = filtered.join(':');\n  return joined;",
      },
      "cascade",
    );
    expect(out.matchStage).toBe(4);
    expect(out.replacements).toBe(1);
    expect(readFileSync(join(root, "handler.ts"), "utf8")).toContain("    const filtered = segments.filter((s) => s.length > 1);");
  });

  test("refuses when two near-identical candidate blocks tie at stage 4", async () => {
    const { root } = setup("stage4-tie");
    const block = "    const alphaValue = computeFirstValue(input);\n    const betaValue = computeSecondValue(input);\n    const gammaValue = computeThirdValue(input);\n    const deltaValue = computeFourthValue(input);\n    return alphaValue + betaValue + gammaValue + deltaValue;";
    const fileText = `function first() {\n${block}\n}\nfunction second() {\n${block}\n}\n`;
    write(root, "tie.ts", fileText);
    await expect(
      runEdit(
        root,
        {
          path: "tie.ts",
          old_string: block.replace("gammaValue", "gammaValu").replace(/^ {4}/gm, ""),
          new_string: "return 0;",
          replace_all: true,
        },
        "cascade",
      ),
    ).rejects.toThrow("old_string matches 2 regions at stage 4; add more context");
    expect(readFileSync(join(root, "tie.ts"), "utf8")).toBe(fileText);
  });

  test("stage 4 accepts when second-best non-overlapping window is >= 0.05 lower and refuses when < 0.05 lower", async () => {
    const { root } = setup("stage4-margin");
    const block = (line3: string) =>
      [
        "    const lineOne_item = 'alpha_bravo_charlie_delta';",
        "    const lineTwo_item = 'echo_foxtrot_golf_hotel';",
        `    const lineThree_item = '${line3}';`,
        "    const lineFour_item = 'juliet_kilo_lima_mike';",
        "    const lineFive_item = 'november_oscar_papa_quebec';",
      ].join("\n");
    const needle = [
      "const lineOne_item = 'alpha_bravo_charlie_delta';",
      "const lineTwo_item = 'echo_foxtrot_golf_hotel';",
      "const lineThree_item = 'india_romeo_sierra_tango_000X';",
      "const lineFour_item = 'juliet_kilo_lima_mike';",
      "const lineFive_item = 'november_oscar_papa_quebec';",
    ].join("\n");

    write(root, "margin-pass.ts", `function winner() {\n${block("india_romeo_sierra_tango_0000")}\n}\nfunction runnerUp() {\n${block("XXXXXXXXXXXXXXXrra_tango_0000")}\n}\n`);
    const out = await runEdit(root, { path: "margin-pass.ts", old_string: needle, new_string: needle.replace("alpha_bravo_charlie_delta", "updated") }, "cascade");
    expect(out.matchStage).toBe(4);
    expect(readFileSync(join(root, "margin-pass.ts"), "utf8")).toContain("function winner() {\n    const lineOne_item = 'updated';");

    write(root, "margin-fail.ts", `function winner() {\n${block("india_romeo_sierra_tango_0000")}\n}\nfunction runnerUp() {\n${block("XXXXXXXXXXX_sierra_tango_0000")}\n}\n`);
    await expect(runEdit(root, { path: "margin-fail.ts", old_string: needle, new_string: "const replaced = true;" }, "cascade")).rejects.toThrow(
      "old_string matches 2 regions at stage 4; add more context",
    );
  });

  test("skips stage 4 when old_string exceeds 60 lines or file exceeds 5000 lines", async () => {
    const { root } = setup("stage4-caps");
    const sixtyOne = Array.from({ length: 61 }, (_, i) => `    const line${i} = ${i};`);
    write(root, "wide-needle.ts", [...sixtyOne, ""].join("\n"));
    const needle61 = [...sixtyOne];
    needle61[10] = "    const lineX0 = 10;";
    await expect(runEdit(root, { path: "wide-needle.ts", old_string: needle61.join("\n"), new_string: "    const replaced = 1;" }, "cascade")).rejects.toThrow(
      /no match for old_string; closest match/,
    );

    write(root, "big.ts", Array.from({ length: 5001 }, (_, i) => `const item_${i} = computeValue(${i});`).join("\n") + "\n");
    await expect(
      runEdit(root, { path: "big.ts", old_string: "const item_4900 = computeValu(4900);\nconst item_4901 = computeValue(4901);\nconst item_4902 = computeValue(4902);", new_string: "const replaced = 0;" }, "cascade"),
    ).rejects.toThrow(/no match for old_string; closest match/);
  });

  test("finishes stage 4 on a 5000-line file in under 1 second", async () => {
    const { root } = setup("stage4-perf");
    const tag = (i: number) => ((i * 2654435761) >>> 0).toString(36).padStart(7, "0");
    const lines = Array.from({ length: 5000 }, (_, i) => `    const metric_${tag(i)} = calculateAggregateScore(records[${String(i).padStart(4, "0")}]);`);
    write(root, "large.ts", lines.join("\n") + "\n");
    const t0 = performance.now();
    const out = await runEdit(
      root,
      {
        path: "large.ts",
        old_string: [4500, 4501, 4502, 4503, 4504].map((i, idx) => `const metric_${tag(i)} = ${idx === 2 ? "calculateAggregateScor" : "calculateAggregateScore"}(records[${i}]);`).join("\n"),
        new_string: [4500, 4501, 4502, 4503, 4504].map((i, idx) => (idx === 2 ? `const metric_${tag(i)} = 0;` : `const metric_${tag(i)} = calculateAggregateScore(records[${i}]);`)).join("\n"),
      },
      "cascade",
    );
    expect(out.matchStage).toBe(4);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(readFileSync(join(root, "large.ts"), "utf8")).toContain(`    const metric_${tag(4502)} = 0;\n`);
  });
});

describe("exact policy, CRLF preservation, AST gate, and ctx wiring", () => {
  test("exact and omitted editPolicy fail with the stage 1-2 closest match message", async () => {
    const { root } = setup("exact-parity");
    write(root, "s3.ts", "function f() {\n    const alpha = 1;\n    const beta = 2;\n}\n");
    await expect(runEdit(root, { path: "s3.ts", old_string: "const alpha = 1;\nconst beta = 2;", new_string: "const alpha = 9;" })).rejects.toThrow(
      "no match for old_string; closest match at lines 1-2: function f() { |     const alpha = 1;",
    );
    await expect(runEdit(root, { path: "s3.ts", old_string: "const alpha = 1;\nconst beta = 2;", new_string: "const alpha = 9;" }, "exact")).rejects.toThrow(
      "no match for old_string; closest match at lines 1-2: function f() { |     const alpha = 1;",
    );

    write(root, "s4.ts", "const longVariableAlpha = 100;\nconst longVariableBeta = 200;\nconst longVariableGamma = 300;\nconst longVariableDelta = 400;\nconst longVariableEpsilon = 500;\n");
    const s4Old = "const longVariableAlpha = 100;\nconst longVariableBeta = 200;\nconst longVariableGama = 300;\nconst longVariableDelta = 400;\nconst longVariableEpsilon = 500;";
    await expect(runEdit(root, { path: "s4.ts", old_string: s4Old, new_string: "const x = 1;" })).rejects.toThrow(/no match for old_string; closest match at lines /);
    await expect(runEdit(root, { path: "s4.ts", old_string: s4Old, new_string: "const x = 1;" }, "exact")).rejects.toThrow(/no match for old_string; closest match at lines /);
  });

  test("CRLF file keeps CRLF endings after stage 3 and stage 4 edits", async () => {
    const { root } = setup("crlf-cascade");
    write(root, "c3.ts", "function f() {\r\n    const first = 1;\r\n    const second = 2;\r\n}\r\n");
    const out3 = await runEdit(root, { path: "c3.ts", old_string: "const first = 1;\nconst second = 2;", new_string: "const first = 10;\nconst second = 20;" }, "cascade");
    expect(out3.matchStage).toBe(3);
    const after3 = readFileSync(join(root, "c3.ts"), "utf8");
    expect(after3).toBe("function f() {\r\n    const first = 10;\r\n    const second = 20;\r\n}\r\n");
    expect(after3.replaceAll("\r\n", "")).not.toContain("\n");

    const crlf4 = "function g() {\r\n    const alphaSetting = 1;\r\n    const betaSetting = 2;\r\n    const gammaSetting = 3;\r\n    const deltaSetting = 4;\r\n    return alphaSetting + deltaSetting;\r\n}\r\n";
    write(root, "c4.ts", crlf4);
    const out4 = await runEdit(
      root,
      {
        path: "c4.ts",
        old_string: "const alphaSetting = 1;\nconst betaSetting = 2;\nconst gammaSettig = 3;\nconst deltaSetting = 4;\nreturn alphaSetting + deltaSetting;",
        new_string: "const alphaSetting = 1;\nconst betaSetting = 2;\nconst gammaSetting = 30;\nconst deltaSetting = 4;\nreturn alphaSetting + deltaSetting;",
      },
      "cascade",
    );
    expect(out4.matchStage).toBe(4);
    const after4 = readFileSync(join(root, "c4.ts"), "utf8");
    expect(after4).toBe(crlf4.replace("gammaSetting = 3", "gammaSetting = 30"));
    expect(after4.replaceAll("\r\n", "")).not.toContain("\n");
  });

  test("AST gate refuses a syntax-breaking edit matched at stage 4", async () => {
    const { root } = setup("ast-stage4");
    const source = "export function calc(value: number): number {\n    const doubled = value * 2;\n    const tripled = value * 3;\n    const quadrupled = value * 4;\n    return doubled + tripled + quadrupled;\n}\n";
    write(root, "calc.ts", source);
    await expect(
      runEdit(
        root,
        {
          path: "calc.ts",
          old_string: "const doubled = value * 2;\nconst tripld = value * 3;\nconst quadrupled = value * 4;\nreturn doubled + tripled + quadrupled;",
          new_string: "const doubled = ;\nconst tripled = value * 3;\nconst quadrupled = value * 4;\nreturn doubled + tripled + quadrupled;",
        },
        "cascade",
      ),
    ).rejects.toThrow("edit would break the syntax of calc.ts");
    expect(readFileSync(join(root, "calc.ts"), "utf8")).toBe(source);
  });

  test("engine ctx wiring passes editPolicy from profile in dispatch and batch-prefetch", async () => {
    const runEngineCase = async (runId: string, profile?: DialectProfile) => {
      const { root, stateDir, db } = setup(`engine-${runId}`);
      write(root, "f.ts", "function f() {\n    const x = 1;\n    return x;\n}\n");
      const seen: Array<{ hasKey: boolean; value: ToolContext["editPolicy"] }> = [];
      const probeTool: ToolDef = {
        name: "probe_ctx",
        version: "1.0.0",
        description: "Read-only probe recording ToolContext.editPolicy.",
        inputSchema: z.strictObject({ tag: z.string() }),
        schemaVersion: 1,
        tier: "read",
        effectClass: "read",
        reversibility: "reversible",
        validate: deriveValidate(z.strictObject({ tag: z.string() }), () => null),
        run: (_args, ctx) => {
          seen.push({ hasKey: "editPolicy" in ctx, value: ctx.editPolicy });
          return { editPolicy: ctx.editPolicy ?? null };
        },
      };
      const manifest: GraphManifestSpec = {
        id: `loop-${runId}`,
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "loop-1",
        planEnvelope: { allowedTools: ["read_file", "write_file", "edit_file", "probe_ctx"], maxEffectClass: "persistent_effect", allowOutsideRoot: false },
        nodes: [
          { id: "loop-1", kind: "loop", declaredEffectClass: "file_write", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
          { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "loop-1", to: "stop-1" }],
      };
      const provider = createStubProvider((_req, turn) => {
        if (turn === 0) return stubTurn({ calls: [{ id: "p1", name: "probe_ctx", args: { tag: "a" } }, { id: "p2", name: "probe_ctx", args: { tag: "b" } }, { id: "r1", name: "read_file", args: { path: "f.ts" } }] });
        if (turn === 1) return stubTurn({ calls: [{ id: "e1", name: "edit_file", args: { path: "f.ts", old_string: "const x = 1;\nreturn x;", new_string: "const x = 2;\nreturn x;" } }] });
        return stubTurn({ text: "done" });
      });
      const opts = { mode: "build" as const, projectRoot: root, stateDir, provider, registry: createRegistry([readFileTool, writeFileTool, editFileTool, probeTool]), ...(profile ? { profile } : {}) };
      const initial = await runGraph(db, runId, manifest, opts);
      const outcome = initial.status === "paused" ? await resumeGraph(db, runId, { ...opts, humanApprovalId: `h-${runId}` }) : initial;
      const editEv = readRun(db, runId).find((e) => e.kind === "tool.result" && JSON.parse(e.payload).tool === "edit_file");
      const content = readFileSync(join(root, "f.ts"), "utf8");
      const projectionsOk = verifyProjections(db, runId).ok;
      db.close();
      return { outcome, seen, editPayload: JSON.parse(editEv!.payload) as { ok: boolean; error?: string; output?: EditFileOutput }, content, projectionsOk };
    };

    const cascadeRes = await runEngineCase("cascade", localProfile("http://127.0.0.1:11434/v1"));
    expect(cascadeRes.outcome.status).toBe("succeeded");
    expect(cascadeRes.seen).toEqual([{ hasKey: true, value: "cascade" }, { hasKey: true, value: "cascade" }]);
    expect(cascadeRes.editPayload.ok).toBe(true);
    expect(cascadeRes.editPayload.output?.matchStage).toBe(3);
    expect(cascadeRes.content).toBe("function f() {\n    const x = 2;\n    return x;\n}\n");
    expect(cascadeRes.projectionsOk).toBe(true);

    for (const [id, prof, expectedSeen] of [
      ["exact", ANTHROPIC, [{ hasKey: true, value: "exact" }, { hasKey: true, value: "exact" }]],
      ["omit", undefined, [{ hasKey: false, value: undefined }, { hasKey: false, value: undefined }]],
    ] as const) {
      const res = await runEngineCase(id, prof);
      expect(res.outcome.status).toBe("succeeded");
      expect(res.seen).toEqual([...expectedSeen]);
      expect(res.editPayload.ok).toBe(false);
      expect(res.editPayload.error).toContain("no match for old_string; closest match");
      expect(res.content).toBe("function f() {\n    const x = 1;\n    return x;\n}\n");
      expect(res.projectionsOk).toBe(true);
    }
  });
});

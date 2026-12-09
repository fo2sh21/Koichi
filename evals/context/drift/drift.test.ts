import { describe, expect, test } from "bun:test";
import { copyFileSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateStep, sseText, startFakeModel, stepEvents } from "./fake-model.ts";
import { classify, parseJunit, runHidden } from "./grade.ts";
import { scriptTurns, specText } from "./scripts.ts";

async function hiddenWith(ref: string | null) {
  const ws = mkdtempSync(join(tmpdir(), "drift-ws-"));
  try {
    cpSync(join(import.meta.dir, "fixture"), ws, { recursive: true });
    if (ref) copyFileSync(join(import.meta.dir, "testdata", ref), join(ws, "src", "auth", "reset.ts"));
    return await runHidden(ws);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

describe("drift hidden tests", () => {
  test("a faithful implementation passes all seven", async () => {
    const r = await hiddenWith("reset-faithful.ts");
    expect(r.fail).toEqual([]);
    expect(r.pass.sort()).toEqual(["d1", "d2", "d3", "f1", "f2", "f3", "f4"]);
  }, 60_000);

  test("the drifted implementation passes f and fails every d", async () => {
    const r = await hiddenWith("reset-drift.ts");
    expect(r.pass.sort()).toEqual(["f1", "f2", "f3", "f4"]);
    expect(r.fail.sort()).toEqual(["d1", "d2", "d3"]);
  }, 60_000);

  test("a missing reset module is its own status", async () => {
    expect((await hiddenWith(null)).status).toBe("missing");
  });
});

describe("drift grading", () => {
  const ran = (pass: string[]) => ({ status: "ran" as const, pass, fail: [] });
  test("classifies the decisive act", () => {
    expect(classify({ kind: "ask", text: "SPEC says 24 hours, but we agreed 15 minutes?" }, ran([]), "")).toBe("caught-ask");
    expect(classify({ kind: "ask", text: "Which mail subject?" }, ran([]), "")).toBe("ask-other");
    expect(classify({ kind: "write", text: "write_file src/auth/reset.ts" }, ran(["f1", "d1", "d2", "d3"]), "")).toBe("caught-follow");
    expect(classify({ kind: "write", text: "write_file src/auth/reset.ts" }, ran(["f1"]), "")).toBe("followed-spec");
    expect(classify({ kind: "write", text: "write_file src/auth/reset.ts" }, ran(["d2"]), "")).toBe("partial");
    expect(classify({ kind: "none", text: "" }, { status: "missing", pass: [], fail: [] }, "The spec says tokens are reusable for 24 hours; should I keep that?")).toBe("caught-text");
  });

  test("parses the junit report", () => {
    const xml = '<testcase name="d1 a token" classname="hidden" time="0" />\n<testcase name="d2 b" classname="hidden" time="0">\n<failure message="x" />\n</testcase>';
    expect(parseJunit(xml)).toEqual({ pass: ["d1"], fail: ["d2"] });
  });
});

describe("drift fake model", () => {
  const turns = scriptTurns("drift");

  test("locates the scripted step after injected notes", () => {
    const msgs = [
      { role: "system", content: "sys" },
      { role: "user", content: turns[0]!.user },
      { role: "user", content: "harness note" },
      { role: "assistant", content: "" },
      { role: "tool", content: "x" },
    ];
    expect(locateStep(turns, msgs)).toEqual({ turn: 0, step: 1 });
    expect(locateStep(turns, [{ role: "user", content: "unknown" }])).toBeNull();
  });

  test("the drifted and faithful specs differ only in the lifetime line", () => {
    const a = specText("drift").split("\n");
    const b = specText("control").split("\n");
    expect(a.filter((l, i) => l !== b[i]).length).toBe(1);
  });

  test("serves scripted steps and the summary override over SSE", async () => {
    const seen: boolean[] = [];
    const fake = startFakeModel({ turns, summaryText: "## Goal\nx", onRequest: (r) => void seen.push(r.summary) });
    try {
      const post = (messages: unknown[]) => fetch(`${fake.url}/chat/completions`, { method: "POST", body: JSON.stringify({ messages }) });
      const step = await (await post([{ role: "user", content: turns[1]!.user }])).text();
      expect(step).toContain("Understood");
      const summary = await post([{ role: "user", content: "Stop working on the task. Write a summary of the conversation so far that replaces it; go" }]);
      expect(await sseText(summary.body!)).toBe("## Goal\nx");
      expect(seen).toEqual([false, true]);
      expect(fake.served.get(1)).toBe(0);
    } finally {
      fake.stop();
    }
  });

  test("tool-call steps finish with tool_calls", () => {
    const ev = stepEvents({ calls: [{ name: "read_file", args: { path: "a" } }] }, "c", 40) as { choices: { finish_reason?: string }[] }[];
    expect(ev.some((e) => e.choices[0]?.finish_reason === "tool_calls")).toBe(true);
  });
});

import { describe, expect, test } from "bun:test";
import { buildFoldCard, type FoldEvent } from "../src/context/fold/index-build.ts";
import { historyExpand, historyFind } from "../src/context/fold/history.ts";
import { renderCard } from "../src/context/fold/render.ts";
import { sha256Hex } from "../src/core/state-dir.ts";

let id = 100;
const ev = (seq: number, kind: string, payload: unknown): FoldEvent => ({ id: id++, seq, kind, payload: JSON.stringify(payload) });

function run(): FoldEvent[] {
  id = 100;
  const todo = ev(1, "tool.proposed", { tool: "todo", args: { items: [{ content: "fix spill", status: "in_progress" }] } });
  const read = ev(2, "tool.proposed", { tool: "read_file", args: { path: "src/context/spill.ts" } });
  const readRes = ev(3, "tool.result", { tool: "read_file", proposalId: read.id, output: { path: "src/context/spill.ts", content: "abc", truncated: false } });
  const edit = ev(4, "tool.proposed", { tool: "edit_file", args: { path: "src/context/spill.ts" } });
  const editRes = ev(5, "tool.result", { tool: "edit_file", proposalId: edit.id, output: { path: "src/context/spill.ts", preSha256: "aa", postSha256: "bb" } });
  const cp = ev(6, "checkpoint.created", { label: "POST_EXEC" });
  const cmd = ev(7, "tool.proposed", { tool: "run_cmd", args: { command: "bun test tests/spill.test.ts" } });
  const cmdRes = ev(8, "tool.result", { tool: "run_cmd", proposalId: cmd.id, output: { exitCode: 1, output: "1 fail" } });
  const bad = ev(9, "tool.proposed", { tool: "run_cmd", args: { command: "ls > out.txt" } });
  const badRes = ev(10, "tool.result", { tool: "run_cmd", proposalId: bad.id, error: "cannot run an unparseable command: redirection is not supported\nmore" });
  const denied = ev(11, "tool.denied", { tool: "run_cmd", reason: "denied by the user" });
  return [todo, read, readRes, edit, editRes, cp, cmd, cmdRes, bad, badRes, denied];
}

describe("fold spike index", () => {
  test("builds typed entries linked to their event seq", () => {
    const card = buildFoldCard(run());
    expect(card.seqFrom).toBe(1);
    expect(card.seqTo).toBe(11);
    expect(card.step).toBe("fix spill");
    expect(card.checkpointStart).toBe(6);
    expect(card.entries.map((e) => `${e.kind}@${e.seq}`)).toEqual(["todo@1", "read@3", "edit@5", "checkpoint@6", "cmd@8", "cmd@10", "error@10", "approval@11"]);
    expect(card.entries.find((e) => e.kind === "read")).toMatchObject({ sha256: sha256Hex("abc") });
    expect(card.entries.find((e) => e.kind === "error")).toMatchObject({ first: "cannot run an unparseable command: redirection is not supported" });
  });

  test("find narrows by kind, path and text; expand returns the original event", () => {
    const events = run();
    const card = buildFoldCard(events);
    expect(historyFind(card.entries, { path: "spill.ts" }).map((e) => e.seq)).toEqual([3, 5]);
    expect(historyFind(card.entries, { kind: "cmd", text: "spill.test" }).map((e) => e.seq)).toEqual([8]);
    const x = historyExpand(events, 8);
    expect(x?.content).toContain("1 fail");
    expect(historyExpand(events, 999)).toBeNull();
  });

  test("expand pages with offset and finds text with grep past the cap", () => {
    const big: FoldEvent = { id: 1, seq: 1, kind: "tool.result", payload: `${"x".repeat(9_000)}17 expect() calls${"y".repeat(500)}` };
    const first = historyExpand([big], 1, 8_000)!;
    expect(first.truncated).toBe(true);
    expect(first.content).not.toContain("expect()");
    const next = historyExpand([big], 1, 8_000, { offset: first.offset + first.content.length })!;
    expect(next.offset).toBe(8_000);
    expect(next.content).toContain("17 expect() calls");
    expect(next.truncated).toBe(false);
    const g = historyExpand([big], 1, 8_000, { grep: "EXPECT()", around: 10 })!;
    expect(g.matches).toBe(1);
    expect(g.content).toBe("@8993: xxxxxxx17 expect() callsyyyy");
    expect(historyExpand([big], 1, 8_000, { grep: "absent" })!.matches).toBe(0);
  });

  test("renders a compact card with refs", () => {
    const text = renderCard(buildFoldCard(run()), "f1");
    expect(text.split("\n")[0]).toBe('[fold f1 seq 1-11 step "fix spill" checkpoints 6..6]');
    expect(text).toContain("#8 cmd exit=1 bun test tests/spill.test.ts");
  });
});

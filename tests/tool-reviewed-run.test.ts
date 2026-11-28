import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { projectEvent } from "../src/daemon/project.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(): { root: string; stateDir: string; outsideFile: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-reviewed-e2e-")));
  dirs.push(base);
  const root = join(base, "proj");
  const outside = join(base, "outside");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const outsideFile = join(outside, "note.txt");
  writeFileSync(outsideFile, "outside-bytes");
  return { root, stateDir: join(base, "state"), outsideFile };
}

function reviewAllowProvider() {
  return createStubProvider((req: CompiledRequest) => {
    if (!JSON.stringify(req.body ?? {}).includes("You review one proposed tool call")) {
      throw new Error("expected only a reviewer call");
    }
    return stubTurn({
      text: `{"verdict":"allow","reason":"read-only probe"}`,
      usage: { inputTokens: 3, outputTokens: 2 },
    });
  });
}

describe("reviewer allow end to end", () => {
  test("a smart review logs approval.reviewed and projects tool.reviewed", async () => {
    const { root, stateDir, outsideFile } = setup();
    const db = openLog(":memory:");
    const out = await runGraph(
      db,
      "rev",
      buildDirectGraph({ id: "rev", version: "1.0.0", tool: "read_file", args: { path: outsideFile } }),
      { mode: "build", smart: true, projectRoot: root, stateDir, provider: reviewAllowProvider(), model: "stub/model" },
    );
    expect(out.status).toBe("succeeded");

    const events = readRun(db, "rev");
    const reviewed = events.filter((e) => e.kind === "approval.reviewed");
    expect(reviewed).toHaveLength(1);
    expect(JSON.parse(reviewed[0]!.payload)).toMatchObject({ verdict: "allow", reason: "read-only probe" });

    const items = reviewed.map((e) => projectEvent(e)).filter((i) => i !== null);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: "tool.reviewed", turnId: "rev", verdict: "allow", reason: "read-only probe", model: "stub/model" });
    const proposed = events.filter((e) => e.kind === "tool.proposed").map((e) => projectEvent(e));
    expect(proposed[0]).toMatchObject({ type: "tool_call", itemId: (items[0] as { itemId: string }).itemId });
    expect(verifyProjections(db, "rev").ok).toBe(true);
    db.close();
  });
});

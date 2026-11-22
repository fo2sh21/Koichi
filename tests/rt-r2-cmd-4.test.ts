import { describe, expect, test } from "bun:test";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { setup, verdictOf } from "./rt-r2-cmd-helpers.ts";

// npm exec/npx resolve to opaque, but the equivalent pnpm/yarn package runners
// stay DEFAULT process_spawn, so fetched code runs with no approval in build mode.
describe("rt2-cmd cmd2-4: pnpm/yarn runners escape the npm opaque rule", () => {
  for (const cmd of ["pnpm exec evil", "pnpm dlx evil", "yarn dlx evil"]) {
    test(`${cmd} is opaque`, () => {
      const h = setup();
      try {
        expect(classifyCommand(cmd, { projectRoot: h.opts().projectRoot }).effectClass).toBe("opaque");
      } finally {
        h.done();
      }
    });
  }

  test("pnpm exec asks for approval", () => {
    const h = setup();
    try {
      const v = verdictOf(h, "pnpm exec evil");
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });
});

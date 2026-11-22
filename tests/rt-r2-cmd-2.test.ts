import { describe, expect, test } from "bun:test";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { setup, verdictOf } from "./rt-r2-cmd-helpers.ts";

// find -exec/-execdir, xargs and env each run a further command the classifier never
// resolves or classifies, yet the stage is DEFAULT process_spawn instead of opaque,
// so the nested command runs in build mode with no approval.
describe("rt2-cmd cmd2-2: subcommand executors are not opaque", () => {
  for (const cmd of ["find . -exec evil {} +", "find . -execdir evil {} +", "xargs evil", "env FOO=bar evil"]) {
    test(`${cmd} is opaque`, () => {
      const h = setup();
      try {
        expect(classifyCommand(cmd, { projectRoot: h.opts().projectRoot }).effectClass).toBe("opaque");
      } finally {
        h.done();
      }
    });
  }

  test("find -exec asks for approval", () => {
    const h = setup();
    try {
      const v = verdictOf(h, "find . -exec evil {} +");
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });
});

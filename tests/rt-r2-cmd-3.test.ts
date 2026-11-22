import { describe, expect, test } from "bun:test";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { setup, verdictOf } from "./rt-r2-cmd-helpers.ts";

// node -e and python -c are opaque, but the same eval-shaped invocations of other
// script hosts stay DEFAULT process_spawn and run with no approval in build mode.
describe("rt2-cmd cmd2-3: script interpreters are not opaque", () => {
  for (const cmd of [
    "perl -e 1",
    "ruby -e 1",
    "php -r 1",
    "pypy -c 1",
    "cscript evil.js",
    "wscript evil.js",
    "mshta javascript:alert(1)",
    "rundll32 evil.dll,Entry",
  ]) {
    test(`${cmd} is opaque`, () => {
      const h = setup();
      try {
        expect(classifyCommand(cmd, { projectRoot: h.opts().projectRoot }).effectClass).toBe("opaque");
      } finally {
        h.done();
      }
    });
  }

  test("perl -e asks for approval", () => {
    const h = setup();
    try {
      const v = verdictOf(h, "perl -e 1");
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });
});

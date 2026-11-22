import { describe, expect, test } from "bun:test";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { setup, verdictOf } from "./rt-r2-cmd-helpers.ts";

// unzip -d, 7z -o<dir> and tar -f bundles with an attached value are not in the
// positional/flag destination tables, so extracting or creating an archive outside
// the root is allowed with no ask.
describe("rt2-cmd cmd2-8: archive destination flags escape outside-write", () => {
  for (const cmd of [
    `unzip evil.zip -d OUTSIDE/dir`,
    `7z x a.7z -oOUTSIDE/d`,
    `tar -cfOUTSIDE/x.tar .`,
  ]) {
    test(`${cmd.split(" ")[0]} flags an outside destination`, () => {
      const h = setup();
      try {
        const concrete = cmd.replaceAll("OUTSIDE", h.outside);
        const root = h.opts().projectRoot;
        expect(classifyCommand(concrete, { projectRoot: root }).outsideWrite).toBe(true);
        const v = verdictOf(h, concrete);
        expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
      } finally {
        h.done();
      }
    });
  }
});

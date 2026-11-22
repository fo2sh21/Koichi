import { describe, expect, test } from "bun:test";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { setup, verdictOf } from "./rt-r2-cmd-helpers.ts";

// clone, worktree add and submodule add take a destination path the classifier never
// checks, so writing a checkout outside the root is allowed with no ask.
describe("rt2-cmd cmd2-6: git destination operands escape outside-write", () => {
  test("clone to an outside destination asks", () => {
    const h = setup();
    try {
      const v = verdictOf(h, `git clone https://example.com/r ${h.outside}/w`);
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });

  test("worktree add to an outside destination asks", () => {
    const h = setup();
    try {
      const v = verdictOf(h, `git worktree add ${h.outside}/w`);
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });

  test("classification marks outside git destinations as outsideWrite", () => {
    const h = setup();
    try {
      const root = h.opts().projectRoot;
      expect(classifyCommand(`git clone https://example.com/r ${h.outside}/w`, { projectRoot: root }).outsideWrite).toBe(true);
      expect(classifyCommand(`git worktree add ${h.outside}/w`, { projectRoot: root }).outsideWrite).toBe(true);
    } finally {
      h.done();
    }
  });
});

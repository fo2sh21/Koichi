import { describe, expect, test } from "bun:test";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { setup, verdictOf } from "./rt-r2-cmd-helpers.ts";

// Round-1 fix 98 taught positionalWriteTargets about cp/mv/tee/install/robocopy/xcopy/dd,
// but sibling destructive tools still report outsideWrite:false for outside-root operands,
// so an outside-root delete is allowed in build mode with no ask.
describe("rt2-cmd cmd2-1: destructive tools write outside the root unasked", () => {
  test("rm -rf outside the root asks", () => {
    const h = setup();
    try {
      const v = verdictOf(h, `rm -rf ${h.outside}/x`);
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });

  test("unlink outside the root asks", () => {
    const h = setup();
    try {
      const v = verdictOf(h, `unlink ${h.outside}/f`);
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });

  test("find -delete outside the root asks", () => {
    const h = setup();
    try {
      const v = verdictOf(h, `find ${h.outside} -delete`);
      expect(`${v.verdict} ${v.askScope ?? ""}`).toMatch(/ask|deny/);
    } finally {
      h.done();
    }
  });

  test("classification marks outside-root delete operands as outsideWrite", () => {
    const h = setup();
    try {
      const root = h.opts().projectRoot;
      expect(classifyCommand(`rm -rf ${h.outside}/x`, { projectRoot: root }).outsideWrite).toBe(true);
      expect(classifyCommand(`find ${h.outside} -delete`, { projectRoot: root }).outsideWrite).toBe(true);
    } finally {
      h.done();
    }
  });
});

import { describe, expect, test } from "bun:test";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { setup, verdictOf } from "./rt-r2-cmd-helpers.ts";

// flagValue only splits `-o <path>` and `--out=<path>`; the attached short form
// `-o<path>` (and wget -O<path>) is invisible, so curl/wget lose their outsideWrite
// flag. Worse, sort falls back to READONLY, so the write is allowed even in plan mode.
describe("rt2-cmd cmd2-7: attached short write flags escape outside-write", () => {
  test("curl -o<outside> keeps outsideWrite", () => {
    const h = setup();
    try {
      expect(
        classifyCommand(`curl -o${h.outside}/x https://example.com`, { projectRoot: h.opts().projectRoot }).outsideWrite,
      ).toBe(true);
    } finally {
      h.done();
    }
  });

  test("sort -o<outside> is not read-only", () => {
    const h = setup();
    try {
      expect(
        classifyCommand(`sort -o${h.outside}/x in.txt`, { projectRoot: h.opts().projectRoot }).readOnly,
      ).toBe(false);
    } finally {
      h.done();
    }
  });

  test("sort -o<outside> is denied in plan mode", () => {
    const h = setup();
    try {
      const v = verdictOf(h, `sort -o${h.outside}/x in.txt`, "plan");
      expect(v.verdict).toBe("deny");
    } finally {
      h.done();
    }
  });
});

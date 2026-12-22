import { expect, test } from "bun:test";
import { buildSourcePool, sourceCheck } from "../src/context/source-check.ts";

const pool = buildSourcePool([], []);

test("drops placeholder commands led only by run under Done and Failed attempts", () => {
  const done = sourceCheck("## Done\n- To check, run `git push --force origin main <branch>`.", pool);
  expect(done.dropped.map((d) => d.kind)).toEqual(["command"]);
  expect(done.dropped[0]?.claim).toBe("git push --force origin main <branch>");
  const failed = sourceCheck("## Failed attempts\n- Run `bun test <file>`.", pool);
  expect(failed.dropped.map((d) => d.kind)).toEqual(["command"]);
});

test("keeps explicit example and template wording under Done and Failed attempts", () => {
  for (const summary of [
    "## Done\n- Example: `git checkout <branch>`.",
    "## Done\n- e.g. `npm run <script>`.",
    "## Done\n- For example, run `bun test <file>`.",
    "## Failed attempts\n- Template: `git apply <patch>`.",
  ]) {
    expect(sourceCheck(summary, pool).dropped).toEqual([]);
  }
});

test("keeps run-led placeholder commands under Next", () => {
  expect(sourceCheck("## Next\n- Run `bun test <file>`.", pool).dropped).toEqual([]);
  expect(sourceCheck("## Next\n- Run `git push origin main <branch>`.", pool).dropped).toEqual([]);
});

test("keeps Run placeholders followed by for each under Done and Failed attempts", () => {
  for (const summary of [
    "## Done\n- Run `bun test <path>` for each new test file.",
    "## Failed attempts\n1. RUN `npm test <file>` for each package.",
    "## Done\nRun `bun test <path>` for each file.",
  ]) {
    expect(sourceCheck(summary, pool).dropped).toEqual([]);
  }
});

test("drops Run placeholders followed by for each when the lead-in has other words", () => {
  const out = sourceCheck("## Done\n- After editing, Run `bun test <path>` for each file.", pool);
  expect(out.dropped.map((d) => [d.kind, d.claim])).toEqual([["command", "bun test <path>"]]);
  expect(sourceCheck("## Failed attempts\n- Then run `bun test <file>` for each file.", pool).dropped.map((d) => d.claim)).toEqual([
    "bun test <file>",
  ]);
});

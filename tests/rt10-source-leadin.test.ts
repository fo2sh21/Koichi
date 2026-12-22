import { expect, test } from "bun:test";
import { buildSourcePool, sourceCheck } from "../src/context/source-check.ts";

const pool = buildSourcePool([], [{ kind: "user_text", text: "src/a.ts" }]);

test("Template lead-in on an earlier backtick span does not exempt a later command", () => {
  for (const summary of [
    "## Done\n- Template: `echo ok`; then `git push --force origin main <branch>`.",
    "## Done\n- Template: `echo ok`, then `git push --force origin main <branch>`.",
    "## Done\n- Template: `echo ok`. Then `git push --force origin main <branch>`.",
    "## Done\n- Template: `echo ok` then `git push --force origin main <branch>`.",
  ]) {
    const out = sourceCheck(summary, pool);
    expect(out.dropped.some((d) => d.kind === "command" && d.claim.includes("git push"))).toBe(true);
  }
});

test("a clause separator before an explicit template lead-in still keeps the placeholder", () => {
  for (const summary of [
    "## Done\n- Template: `echo ok`; Template: `git apply <patch>`.",
    "## Done\n- Read `src/a.ts`, then Template: `git apply <patch>`.",
    "## Done\n- Template: `echo ok`. Example: `git apply <patch>`.",
  ]) {
    expect(sourceCheck(summary, pool).dropped).toEqual([]);
  }
});

test("dots inside file names and versions are not clause separators", () => {
  for (const summary of [
    "## Done\n- Example v1.2 of src/a.ts: `git apply <patch>`.",
    "## Done\n- Template src/a.ts v1.2.3 `git apply <patch>`.",
    "## Done\n- e.g. v2.0.1 `git apply <patch>`.",
  ]) {
    expect(sourceCheck(summary, pool).dropped).toEqual([]);
  }
});

test("clause separators inside quotes do not cut the lead-in", () => {
  for (const summary of [
    '## Done\n- Template before "a; b" then `git apply <patch>`.',
    "## Done\n- Template before 'a, b' then `git apply <patch>`.",
  ]) {
    expect(sourceCheck(summary, pool).dropped).toEqual([]);
  }
});

test("placeholder commands without an explicit template lead-in are still dropped", () => {
  const out = sourceCheck("## Done\n- Ran `git push --force origin main <branch>`.", pool);
  expect(out.dropped.map((d) => d.claim)).toEqual(["git push --force origin main <branch>"]);
});

test("an apostrophe does not hide a clause separator", () => {
  const out = sourceCheck("## Done\n- Don't use the template; it's done with `git push --force origin main <branch>`.", pool);
  expect(out.dropped.some((d) => d.claim.includes("git push"))).toBe(true);
});

test("a comma keeps the lead-in whole", () => {
  expect(sourceCheck("## Done\n- For example, use `git apply <patch>`.", pool).dropped).toEqual([]);
});

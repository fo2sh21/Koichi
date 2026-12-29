import { expect, test } from "bun:test";
import { pickDiagnostics } from "../src/context/diagnostic-lines.ts";
import { spill } from "../src/context/spill.ts";

test("failures are picked before warnings and passing tests that mention errors", () => {
  const lines = ["warning: a", "(pass) handles errors", "0 errors", "error: real", "warning: b"];
  expect(pickDiagnostics(lines, 1)).toEqual(["error: real"]);
  expect(pickDiagnostics(lines, 3)).toEqual(["warning: a", "(pass) handles errors", "error: real"]);
});

test("a real error among many warnings survives the shortened view", () => {
  const lines = Array.from({ length: 5000 }, (_, i) => (i === 4000 ? "error: REAL" : `warning: unused ${i}`));
  expect(spill(lines.join("\n"))).toContain("error: REAL");
});

test("the banner does not promise the whole output when parts were already left out", () => {
  const output = "line of text\n".repeat(5000);
  const view = (truncated: boolean) => spill(JSON.stringify({ output, truncated }), undefined, { handle: "o1" });
  expect(view(true)).toContain("shows all that was kept");
  expect(view(false)).toContain("shows it all");
});

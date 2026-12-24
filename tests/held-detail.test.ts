import { expect, test } from "bun:test";
import { detailBudget, heldDetail } from "../src/daemon/sessions/held-detail.ts";

test("every argument is shown, the command first and with all its lines", () => {
  expect(heldDetail({ timeoutMs: 5, command: "echo hi\nrm -rf x" })).toBe("command:\necho hi\nrm -rf x\ntimeoutMs: 5");
  expect(heldDetail({ path: "a.txt", content: "one" })).toBe("path: a.txt\ncontent: one");
});

test("a cut says so and stays inside the wire limit", () => {
  const text = heldDetail({ command: "x".repeat(1_100_000) });
  expect(text.length).toBeLessThanOrEqual(1_048_576);
  expect(text).toEndWith("… cut: 1100009 characters in all");
});

test("a list that would be too long says which calls it left out", () => {
  const fit = detailBudget();
  const big = "x".repeat(1_000_000);
  expect(fit(big)).toBe(big);
  expect(fit(big)).toBe(big);
  expect(fit(big)).toStartWith("Not shown:");
  expect(fit("small")).toBe("small");
});

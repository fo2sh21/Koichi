import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { scrubSecrets } from "../src/core/event-log.ts";
import { heldArgsRecipe, rebuildHeldArgs } from "../src/gateway/held-args.ts";
import { formatProposalArgsForLog } from "../src/tools/write_file.ts";

const roundTrip = (tool: string, args: unknown): unknown => {
  const formatted = formatProposalArgsForLog(tool, args);
  const recipe = heldArgsRecipe(formatted, args);
  return recipe === null ? "not held" : rebuildHeldArgs(recipe, scrubSecrets(formatted.logArgs), 1, undefined);
};

test.each([
  ["a plain command", { command: "npx mytool" }],
  ["a home path", { command: `npx mytool ${join(homedir(), "proj", "a.txt")}` }],
  ["a home path with forward slashes", { command: `npx mytool "${homedir().replaceAll("\\", "/")}/proj"` }],
  ["a tilde the agent wrote itself", { command: "npx mytool ~/proj" }],
])("%s comes back exactly", (_name, args) => {
  expect(roundTrip("run_cmd", args)).toEqual(args);
});

test("a secret, or a mix that cannot be told apart, is not held", () => {
  expect(roundTrip("run_cmd", { command: `npx mytool ${["sk", "ant", "api03", "A".repeat(60)].join("-")}` })).toBe("not held");
  expect(roundTrip("run_cmd", { command: `npx mytool ~/a ${join(homedir(), "b")}` })).toBe("not held");
});

test("stored args that changed since are refused", () => {
  const args = { command: "npx mytool" };
  const recipe = heldArgsRecipe(formatProposalArgsForLog("run_cmd", args), args)!;
  expect(rebuildHeldArgs(recipe, { command: "npx other" }, 1, undefined)).toBeNull();
});

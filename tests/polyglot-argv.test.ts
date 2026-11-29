import { expect, test } from "bun:test";
import { execArgv } from "../evals/polyglot/runner.ts";

test("polyglot exec refuses asks so network and outside reads stay closed", () => {
  const argv = execArgv("H", "W", "S", "build", "m/x", "do it");
  expect(argv[argv.indexOf("--approve") + 1]).toBe("deny");
  expect(argv[argv.indexOf("--mode") + 1]).toBe("build");
});

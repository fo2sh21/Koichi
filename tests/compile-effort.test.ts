import { describe, test, expect } from "bun:test";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";

describe("openai-compat effort", () => {
  test("sends reasoning_effort only when the profile sets effort", () => {
    const prefix = compilePrefix(defaultRegistry());
    const plain = compile(prefix, [{ kind: "user_text", text: "hi" }], { passBack: "required", profile: OPENCODE_GO });
    expect("reasoning_effort" in plain.body).toBe(false);
    const high = compile(prefix, [{ kind: "user_text", text: "hi" }], { passBack: "required", profile: { ...OPENCODE_GO, effort: "high" } });
    expect(high.body.reasoning_effort).toBe("high");
  });
});

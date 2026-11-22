import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { isSecretPath } from "../src/tools/path-policy.ts";

describe("fs-3: known credential stores are secret paths", () => {
  test("gh hosts.yml (OAuth token store) is a secret path", () => {
    expect(isSecretPath(join("/tmp/rt-home", ".config", "gh", "hosts.yml"))).toBe(true);
  });

  test("docker config.json (auth store) is a secret path", () => {
    expect(isSecretPath(join("/tmp/rt-home", ".docker", "config.json"))).toBe(true);
  });
});

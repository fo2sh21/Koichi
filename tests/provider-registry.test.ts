import { describe, expect, test } from "bun:test";
import { fallbackEntries, profileFor, resolveNamedProvider } from "../src/runtime/provider-registry.ts";
import { DEEPSEEK, OPENCODE_GO } from "../src/providers/profiles.ts";
import { withModelWindow } from "./model-window-helper.ts";

const ENV_KEYS = [
  "OPENCODE_GO_API_KEY",
  "OPENCODE_GO_MODEL",
  "OPENCODE_GO_BASE_URL",
  "OPENCODE_GO_API_BASE",
  "DEEPSEEK_API_KEY",
] as const;

function saveEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

function clearEnv(): void {
  for (const k of ENV_KEYS) delete process.env[k];
}

describe("named providers", () => {
  test("a built-in provider needs its key", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      expect(resolveNamedProvider("deepseek", undefined)).toBeNull();
      const got = resolveNamedProvider("deepseek", { deepseek: { apiKey: "test-key" } });
      expect(got).not.toBeNull();
      expect(got!.profile).toEqual(withModelWindow(DEEPSEEK));
      expect(got!.provider.id).toBe("deepseek");
    } finally {
      restoreEnv(saved);
    }
  });

  test("an unknown name is an error naming it", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      expect(() => resolveNamedProvider("nope", { other: { baseUrl: "http://127.0.0.1:9/v1" } })).toThrow(
        'unknown provider "nope"',
      );
    } finally {
      restoreEnv(saved);
    }
  });

  test("a custom provider without a dialect is local", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      const got = resolveNamedProvider("mine", { mine: { baseUrl: "http://127.0.0.1:9/v1", model: "q" } });
      expect(got).not.toBeNull();
      expect(got!.profile.id).toBe("mine");
      expect(got!.profile.passBack).toBe("none");
      expect(got!.profile.keyRequired).toBe(false);
      expect(got!.model).toBe("q");
      expect(() => resolveNamedProvider("mine", { mine: { model: "q" } })).toThrow('provider "mine" needs a baseUrl');
    } finally {
      restoreEnv(saved);
    }
  });

  test("a dialect copies wire behaviour but never the built-in key", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      process.env.DEEPSEEK_API_KEY = "env-key";
      const profile = profileFor("mine", { baseUrl: "http://127.0.0.1:9/v1", dialect: "deepseek" });
      expect(profile.passBack).toBe("required");
      expect(profile.keyRequired).toBe(true);
      expect(profile.apiKeyEnv).toBeUndefined();
      expect(profile.defaultModel).toBeUndefined();
      expect(profile.sessionHeader).toBeUndefined();
      expect(
        resolveNamedProvider("mine", { mine: { baseUrl: "http://127.0.0.1:9/v1", dialect: "deepseek" } }),
      ).toBeNull();
      expect(() =>
        profileFor("mine", { baseUrl: "http://127.0.0.1:9/v1", dialect: "nope" }),
      ).toThrow('unknown dialect "nope"');
    } finally {
      restoreEnv(saved);
    }
  });

  test("fallback entries resolve names and models in order", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      const entries = fallbackEntries(["deepseek/deepseek-pro", "mine", "deepseek"], {
        deepseek: { apiKey: "test-key" },
        mine: { baseUrl: "http://127.0.0.1:9/v1", model: "q" },
      });
      expect(entries.map((e) => e.provider.id)).toEqual(["deepseek", "mine", "deepseek"]);
      expect(entries.map((e) => e.model)).toEqual(["deepseek-pro", "q", DEEPSEEK.defaultModel]);
    } finally {
      restoreEnv(saved);
    }
  });

  test("a model may contain a slash", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      const entries = fallbackEntries(["mine/qwen/qwen3"], { mine: { baseUrl: "http://127.0.0.1:9/v1" } });
      expect(entries[0]!.model).toBe("qwen/qwen3");
    } finally {
      restoreEnv(saved);
    }
  });

  test("missing key or model in a fallback is an error", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      expect(() => fallbackEntries(["deepseek"], undefined)).toThrow('fallback "deepseek" has no API key');
      expect(() => fallbackEntries(["deepseek"], undefined)).toThrow("DEEPSEEK_API_KEY");
      expect(() => fallbackEntries(["mine"], { mine: { baseUrl: "http://127.0.0.1:9/v1" } })).toThrow(
        'fallback "mine" needs a model',
      );
    } finally {
      restoreEnv(saved);
    }
  });

  test("the opencode-go profile is the built-in one", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      expect(profileFor("opencode-go", undefined)).toBe(OPENCODE_GO);
    } finally {
      restoreEnv(saved);
    }
  });
});

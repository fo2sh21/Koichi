import { describe, expect, test } from "bun:test";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { liveModel } from "../src/runtime/live-model.ts";
import { withModelWindow } from "./model-window-helper.ts";

const ENV_KEYS = [
  "OPENCODE_GO_API_KEY",
  "OPENCODE_GO_MODEL",
  "OPENCODE_GO_BASE_URL",
  "OPENCODE_GO_API_BASE",
  USER_CONFIG_ENV,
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

describe("live model from config", () => {
  test("no key anywhere means no live model", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      expect(liveModel()).toEqual({});
      expect(liveModel({ "opencode-go": { model: "m" } })).toEqual({});
    } finally {
      restoreEnv(saved);
    }
  });

  test("a config key enables the live model, with the config model", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      const got = liveModel({ "opencode-go": { apiKey: "test-key", model: "m-config" } });
      expect(got.provider).toBeDefined();
      expect(got.profile).toEqual(withModelWindow(OPENCODE_GO, "m-config"));
      expect(got.model).toBe("m-config");
    } finally {
      restoreEnv(saved);
    }
  });

  test("env vars win over config", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      process.env.OPENCODE_GO_API_KEY = "env-key";
      process.env.OPENCODE_GO_MODEL = "m-env";
      const fromConfig = liveModel({ "opencode-go": { apiKey: "test-key", model: "m-config" } });
      expect(fromConfig.model).toBe("m-env");
      expect(fromConfig.provider).toBeDefined();
      const fromEnv = liveModel();
      expect(fromEnv.model).toBe("m-env");
      expect(fromEnv.provider).toBeDefined();
    } finally {
      restoreEnv(saved);
    }
  });
});

describe("live-model-fallback", () => {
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

  const go = { "opencode-go": { apiKey: "test-key" } };

  test("a fallback list wraps the primary", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      const got = liveModel({ ...go, deepseek: { apiKey: "test-key" } }, ["deepseek"]);
      expect(got.provider!.id).toBe("opencode-go");
      expect(got.profile).toEqual(withModelWindow(OPENCODE_GO));
      expect(liveModel(go, []).provider!.id).toBe("opencode-go");
    } finally {
      restoreEnv(saved);
    }
  });

  test("a typo in the fallback list is an error even without a primary key", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      expect(() => liveModel(go, ["deepseeek"])).toThrow('unknown provider "deepseeek"');
      expect(() => liveModel(undefined, ["deepseeek"])).toThrow('unknown provider "deepseeek"');
    } finally {
      restoreEnv(saved);
    }
  });

  test("with no primary key there is no live model, and backup keys are not checked", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      expect(liveModel(undefined, ["deepseek"])).toEqual({});
    } finally {
      restoreEnv(saved);
    }
  });

  test("a backup with a different pass-back rule is refused", () => {
    const saved = saveEnv();
    try {
      clearEnv();
      expect(() =>
        liveModel({ ...go, mine: { baseUrl: "http://127.0.0.1:9/v1", model: "q" } }, ["mine"]),
      ).toThrow("needs a different passBack body");
    } finally {
      restoreEnv(saved);
    }
  });
});

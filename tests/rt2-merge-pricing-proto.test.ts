import { describe, expect, test } from "bun:test";
import { mergeConfigs, type OperatorConfig } from "../src/config/operator.ts";

describe("mergeConfigs / mergePricingConfig UNSAFE_KEYS filtering", () => {
  test("mergeConfigs filters __proto__ in pricing.models and pricing.providers so prototype is not polluted", () => {
    const base: OperatorConfig = {
      pricing: {
        models: { "deepseek/deepseek-chat": { input: 0.1, output: 0.2 } },
        providers: { local: "openai" },
      },
    };
    const maliciousLayer = JSON.parse(
      '{"pricing":{"models":{"__proto__":{"input":999,"output":999}},"providers":{"constructor":"evil"}}}',
    ) as OperatorConfig;

    const merged = mergeConfigs(base, maliciousLayer);
    expect(Object.getPrototypeOf(merged.pricing!.models)).toBe(Object.prototype);
    expect((merged.pricing!.models as Record<string, unknown>).input).toBeUndefined();
    expect(Object.hasOwn(merged.pricing!.providers!, "constructor")).toBe(false);
  });
});

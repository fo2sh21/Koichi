import { describe, expect, test } from "bun:test";
import { decide } from "../../src/gateway/permissions/decide.ts";
import { DEFAULT_TABLE } from "../../src/gateway/permissions/table.ts";

describe("decide", () => {
  test("a single category returns the table value and the category", () => {
    expect(decide("build", ["network"], DEFAULT_TABLE)).toEqual({ value: "ask", category: "network" });
    expect(decide("plan", ["cmdReadOnly"], DEFAULT_TABLE)).toEqual({ value: "allow", category: "cmdReadOnly" });
    expect(decide("auto", ["harnessConfig"], DEFAULT_TABLE)).toEqual({
      value: "allow",
      category: "harnessConfig",
    });
  });

  test("the strictest value wins in deny, ask, review, allow order", () => {
    expect(decide("build", ["writeProject", "writeOutside", "network"], DEFAULT_TABLE)).toEqual({
      value: "ask",
      category: "writeOutside",
    });
    expect(decide("plan", ["writeProject", "irreversible"], DEFAULT_TABLE)).toEqual({
      value: "deny",
      category: "writeProject",
    });
    expect(decide("smart", ["writeProject", "irreversible"], DEFAULT_TABLE)).toEqual({
      value: "review",
      category: "irreversible",
    });
  });

  test("smart review beats build ask for the same categories", () => {
    expect(decide("smart", ["readOutside"], DEFAULT_TABLE).value).toBe("review");
    expect(decide("build", ["readOutside"], DEFAULT_TABLE).value).toBe("ask");
  });
});

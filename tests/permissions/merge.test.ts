import { describe, expect, test } from "bun:test";
import { mergePermissions, parsePermissions } from "../../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../../src/gateway/permissions/table.ts";

describe("parsePermissions", () => {
  test("missing input parses to an empty table", () => {
    expect(parsePermissions(undefined, "test")).toEqual({});
  });

  test("true and false normalise to allow and deny", () => {
    expect(parsePermissions({ build: { network: true, cmd: false } }, "test")).toEqual({
      build: { network: "allow", cmd: "deny" },
    });
  });

  test("all four values parse", () => {
    expect(
      parsePermissions({ smart: { network: "review", publish: "ask", cmd: "allow", system: "deny" } }, "test"),
    ).toEqual({ smart: { network: "review", publish: "ask", cmd: "allow", system: "deny" } });
  });

  test("bad input errors name the source", () => {
    expect(() => parsePermissions("nope", "global")).toThrow('global: permissions must be an object');
    expect(() => parsePermissions({ hyper: {} }, "global")).toThrow(
      'global: unknown permissions mode "hyper"',
    );
    expect(() => parsePermissions({ build: { teleport: "allow" } }, "project")).toThrow(
      'project: unknown permissions category "build.teleport"',
    );
    expect(() => parsePermissions({ build: { network: "maybe" } }, "project")).toThrow(
      'project: invalid permissions value for "build.network"',
    );
    expect(() => parsePermissions({ build: 7 }, "global")).toThrow(
      "global: permissions.build must be an object",
    );
  });
});

describe("mergePermissions", () => {
  test("no layers returns the defaults with default sources", () => {
    const merged = mergePermissions(DEFAULT_TABLE);
    expect(merged.table).toEqual(DEFAULT_TABLE);
    expect(merged.source.build.network).toBe("default");
    expect(merged.source.plan.cmdReadOnly).toBe("default");
  });

  test("a global value applies and a project value overrides only its own keys", () => {
    const merged = mergePermissions(
      DEFAULT_TABLE,
      { build: { network: "allow" } },
      { build: { cmd: "deny" } },
    );
    expect(merged.table.build.network).toBe("allow");
    expect(merged.source.build.network).toBe("global");
    expect(merged.table.build.cmd).toBe("deny");
    expect(merged.source.build.cmd).toBe("project");
    expect(merged.table.build.publish).toBe("ask");
    expect(merged.source.build.publish).toBe("default");
  });

  test("a key the project leaves out falls through to global", () => {
    const merged = mergePermissions(
      DEFAULT_TABLE,
      { plan: { cmd: "ask" }, smart: { network: "allow" } },
      { plan: { network: "allow" } },
    );
    expect(merged.table.plan.cmd).toBe("ask");
    expect(merged.source.plan.cmd).toBe("global");
    expect(merged.table.plan.network).toBe("allow");
    expect(merged.source.plan.network).toBe("project");
    expect(merged.table.smart.network).toBe("allow");
    expect(merged.source.smart.network).toBe("global");
  });

  test("merging never mutates the default table", () => {
    const before = JSON.stringify(DEFAULT_TABLE);
    mergePermissions(DEFAULT_TABLE, { build: { network: "deny" } }, { auto: { cmd: "ask" } });
    expect(JSON.stringify(DEFAULT_TABLE)).toBe(before);
  });
});

import { describe, expect, test } from "bun:test";
import { categoriesFor, type CallFacts } from "../../src/gateway/permissions/categories.ts";

function facts(over: Partial<CallFacts>): CallFacts {
  return {
    tier: "write",
    effectClass: "file_write",
    readOnly: false,
    inProjectRoot: true,
    outsideWrite: false,
    reversibility: "reversible",
    ...over,
  };
}

describe("categoriesFor", () => {
  test("read tier maps to the project or outside read category", () => {
    expect(categoriesFor(facts({ tier: "read", effectClass: "read" }))).toEqual(["readProject"]);
    expect(categoriesFor(facts({ tier: "read", effectClass: "read", inProjectRoot: false }))).toEqual([
      "readOutside",
    ]);
  });

  test("file_write and git_commit map to writeProject inside, writeOutside outside", () => {
    expect(categoriesFor(facts({ effectClass: "file_write" }))).toEqual(["writeProject"]);
    expect(categoriesFor(facts({ effectClass: "git_commit" }))).toEqual(["writeProject"]);
    expect(categoriesFor(facts({ effectClass: "file_write", inProjectRoot: false }))).toEqual(["writeOutside"]);
    expect(categoriesFor(facts({ effectClass: "file_write", outsideWrite: true }))).toEqual([
      "writeProject",
      "writeOutside",
    ]);
  });

  test("irreversible non-read calls add the irreversible category", () => {
    expect(categoriesFor(facts({ reversibility: "irreversible" }))).toEqual([
      "writeProject",
      "irreversible",
    ]);
    expect(
      categoriesFor(facts({ reversibility: "irreversible", inProjectRoot: false })),
    ).toEqual(["writeOutside", "irreversible"]);
    expect(categoriesFor(facts({ tier: "read", effectClass: "read", reversibility: "irreversible" }))).toEqual([
      "readProject",
    ]);
  });

  test("process_spawn splits on readOnly and gui_action maps to cmd", () => {
    expect(categoriesFor(facts({ tier: "spawn", effectClass: "process_spawn", readOnly: true }))).toEqual([
      "cmdReadOnly",
    ]);
    expect(categoriesFor(facts({ tier: "spawn", effectClass: "process_spawn" }))).toEqual(["cmd"]);
    expect(categoriesFor(facts({ tier: "spawn", effectClass: "gui_action", readOnly: true }))).toEqual(["cmd"]);
  });

  test("opaque maps to cmdRisky and network_call maps to network", () => {
    expect(categoriesFor(facts({ tier: "spawn", effectClass: "opaque" }))).toEqual(["cmdRisky"]);
    expect(categoriesFor(facts({ tier: "network", effectClass: "network_call" }))).toEqual(["network"]);
  });

  test("external_service maps to publish and persistent_effect and spawn map to system", () => {
    expect(categoriesFor(facts({ tier: "network", effectClass: "external_service" }))).toEqual(["publish"]);
    expect(categoriesFor(facts({ tier: "spawn", effectClass: "persistent_effect" }))).toEqual(["system"]);
    expect(categoriesFor(facts({ tier: "spawn", effectClass: "spawn" }))).toEqual(["system"]);
  });

  test("self_config maps to harnessConfig inside and outside the project", () => {
    expect(categoriesFor(facts({ tier: "config", effectClass: "self_config" }))).toEqual(["harnessConfig"]);
    expect(categoriesFor(facts({ tier: "config", effectClass: "self_config", inProjectRoot: false }))).toEqual([
      "harnessConfig",
      "writeOutside",
    ]);
  });

  test("a command that writes outside the project adds writeOutside", () => {
    expect(categoriesFor(facts({ tier: "spawn", effectClass: "process_spawn", outsideWrite: true }))).toEqual([
      "cmd",
      "writeOutside",
    ]);
  });

  test("a read class on a non-read tier still maps by location", () => {
    expect(categoriesFor(facts({ effectClass: "read" }))).toEqual(["readProject"]);
  });
});

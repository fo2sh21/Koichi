import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileTool } from "../src/tools/read_file.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { captureRegistrySnapshot } from "../src/graph/desugar.ts";
import { defaultRegistry, wireSchemaJcs } from "../src/tools/registry.ts";
import { DEFAULT_REGISTRY_VERSION, TOOL_FINGERPRINT_GOLDEN, WIRE_SCHEMA_GOLDEN } from "../tests/golden/registry-golden.ts";

test("wire schema bytes match the golden (Node)", () => {
  assert.equal(wireSchemaJcs(readFileTool), WIRE_SCHEMA_GOLDEN.read_file);
  assert.equal(wireSchemaJcs(writeFileTool), WIRE_SCHEMA_GOLDEN.write_file);
});

test("default registry version and snapshot hash match (Node)", () => {
  assert.equal(defaultRegistry().version, DEFAULT_REGISTRY_VERSION);
  const snap = captureRegistrySnapshot(undefined, defaultRegistry());
  assert.equal(snap.registryVersion, DEFAULT_REGISTRY_VERSION);
  assert.equal(snap.snapshotHash, "92a54ec4960f00ef1a06f7b8b2095324f74ef422718c5c626a135267b5fb0630");
  assert.deepEqual(snap.toolFingerprints, TOOL_FINGERPRINT_GOLDEN);
});

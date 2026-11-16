import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileTool } from "../src/tools/read_file.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { captureRegistrySnapshot } from "../src/graph/desugar.ts";
import { defaultRegistry, wireSchemaJcs } from "../src/tools/registry.ts";
import { DEFAULT_REGISTRY_VERSION, TOOL_FINGERPRINT_GOLDEN, WIRE_SCHEMA_GOLDEN } from "../tests/golden/registry-golden.ts";

// Bun-pinned runs resume on Node, so the wire bytes and registry hash must match across runtimes.
test("wire schema bytes match the golden (Node)", () => {
  assert.equal(wireSchemaJcs(readFileTool), WIRE_SCHEMA_GOLDEN.read_file);
  assert.equal(wireSchemaJcs(writeFileTool), WIRE_SCHEMA_GOLDEN.write_file);
});

test("default registry version and snapshot hash match (Node)", () => {
  assert.equal(defaultRegistry().version, DEFAULT_REGISTRY_VERSION);
  const snap = captureRegistrySnapshot();
  assert.equal(snap.registryVersion, DEFAULT_REGISTRY_VERSION);
  assert.equal(snap.snapshotHash, "dcfc8a89a4e47213d980fb24e7555e96f64c7759db38216561a6d9fc9da9cf32");
  assert.deepEqual(snap.toolFingerprints, TOOL_FINGERPRINT_GOLDEN);
});

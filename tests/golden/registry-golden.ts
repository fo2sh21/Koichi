// M0.2 locked bytes. Never regenerate to make a test pass: a change here is a wire-format and
// registry-hash change that M1 adapters and pinned runs see.

export const WIRE_SCHEMA_GOLDEN = {
  read_file: '{"additionalProperties":false,"properties":{"path":{"minLength":1,"type":"string"}},"required":["path"],"type":"object"}',
  write_file:
    '{"additionalProperties":false,"properties":{"content":{"type":"string"},"expectedMtimeMs":{"type":"number"},"expectedSha256":{"type":"string"},"mode":{"enum":["overwrite","create_only"],"type":"string"},"path":{"minLength":1,"type":"string"}},"required":["path","content"],"type":"object"}',
} as const;

export const DEFAULT_REGISTRY_VERSION = "383b85f3ed4d462c5fc58192fcd75e1176418ac5c68eedc89bc4df2cc3f8f4a5";

/** M0.2b: `toolFingerprint` per default tool, as pinned in `RegistrySnapshot.toolFingerprints`. */
export const TOOL_FINGERPRINT_GOLDEN = {
  read_file: "55b2b2026e4123ba8d2c493c09b21cf23111fdcc8eb5ebb548853b198c9d681d",
  write_file: "2f511652a43bc187e716a5a599b99db4b0af5276ca586e6f10f2dfbc39421c49",
} as const;

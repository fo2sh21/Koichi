// Locked bytes: never regenerate to make a test pass; a change here changes the wire format and the registry hash pinned runs see.

export const WIRE_SCHEMA_GOLDEN = {
  read_file: '{"additionalProperties":false,"properties":{"path":{"minLength":1,"type":"string"}},"required":["path"],"type":"object"}',
  write_file:
    '{"additionalProperties":false,"properties":{"content":{"type":"string"},"expectedMtimeMs":{"type":"number"},"expectedSha256":{"type":"string"},"mode":{"enum":["overwrite","create_only"],"type":"string"},"path":{"minLength":1,"type":"string"}},"required":["path","content"],"type":"object"}',
} as const;

export const DEFAULT_REGISTRY_VERSION = "6d641de488fdbfab221f76ab8abf9551d4ed89c1857afb68f1aadfbdd19d843e";

export const TOOL_FINGERPRINT_GOLDEN = {
  ask_user: "e2fc26af01b21c13ca06a5ed7f5bc8021df920340c3adc0c3fcb38cd1f61c1c9",
  current_time: "82f03b7518c99457b9e501a14f044d71d99692a51f183f265f1037bc9577859f",
  read_file: "55b2b2026e4123ba8d2c493c09b21cf23111fdcc8eb5ebb548853b198c9d681d",
  write_file: "2f511652a43bc187e716a5a599b99db4b0af5276ca586e6f10f2dfbc39421c49",
} as const;

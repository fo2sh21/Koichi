// Locked bytes: never regenerate to make a test pass; a change here changes the wire format and the registry hash pinned runs see.

export const WIRE_SCHEMA_GOLDEN = {
  read_file: '{"additionalProperties":false,"properties":{"path":{"minLength":1,"type":"string"}},"required":["path"],"type":"object"}',
  write_file:
    '{"additionalProperties":false,"properties":{"content":{"type":"string"},"expectedMtimeMs":{"type":"number"},"expectedSha256":{"type":"string"},"mode":{"enum":["overwrite","create_only"],"type":"string"},"path":{"minLength":1,"type":"string"}},"required":["path","content"],"type":"object"}',
} as const;

export const DEFAULT_REGISTRY_VERSION = "bf48f9e5f50a90140683f1ef3e049208a6a3c05a507c80329a89ca36d8b58485";

export const TOOL_FINGERPRINT_GOLDEN = {
  ask_user: "e2fc26af01b21c13ca06a5ed7f5bc8021df920340c3adc0c3fcb38cd1f61c1c9",
  current_time: "82f03b7518c99457b9e501a14f044d71d99692a51f183f265f1037bc9577859f",
  delete_path: "d65707d2792603ced4d461f4748d612bee4b9716e0d981d048d2a66ac23c35ed",
  edit_file: "05d1ded605c03f604a09206285580425cbb76b99996388aa0f6627edb5acacae",
  move_path: "6caa5c6b0b4f29d1b524bc669a9ebaf46bf95470621b4ad0a40653cb16f0edec",
  read_file: "55b2b2026e4123ba8d2c493c09b21cf23111fdcc8eb5ebb548853b198c9d681d",
  run_cmd: "076b416c1c6c58370a661506cc67e6b3d38b77e5dcd6ec607fe3c0253a19e9bd",
  write_file: "2f511652a43bc187e716a5a599b99db4b0af5276ca586e6f10f2dfbc39421c49",
} as const;

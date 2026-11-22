// Locked bytes: never regenerate to make a test pass; a change here changes the wire format and the registry hash pinned runs see.

export const WIRE_SCHEMA_GOLDEN = {
  read_file: '{"additionalProperties":false,"properties":{"path":{"minLength":1,"type":"string"}},"required":["path"],"type":"object"}',
  write_file:
    '{"additionalProperties":false,"properties":{"content":{"type":"string"},"expectedMtimeMs":{"type":"number"},"expectedSha256":{"type":"string"},"mode":{"enum":["overwrite","create_only"],"type":"string"},"path":{"minLength":1,"type":"string"}},"required":["path","content"],"type":"object"}',
} as const;

export const DEFAULT_REGISTRY_VERSION = "983b2b8980a0b7d9172c77b5b64578630f5e9dd3632c0c4118b7b81f5d7d6a8a";

export const TOOL_FINGERPRINT_GOLDEN = {
  ask_user: "e2fc26af01b21c13ca06a5ed7f5bc8021df920340c3adc0c3fcb38cd1f61c1c9",
  current_time: "82f03b7518c99457b9e501a14f044d71d99692a51f183f265f1037bc9577859f",
  delete_path: "d65707d2792603ced4d461f4748d612bee4b9716e0d981d048d2a66ac23c35ed",
  edit_file: "05d1ded605c03f604a09206285580425cbb76b99996388aa0f6627edb5acacae",
  gh: "039f068d9d8b5f95e68542197d4d3995bc94851f8e49daf33015ae37b7ded03c",
  git_commit: "d6bee1f6115721b8448e978833a96faa28d59800c1aa3fc40a2fa8116a68d687",
  list_dir: "0893af3acc631c0885abcb726fbdc37c6556149792adeddb9b66adcc2199a7f7",
  move_path: "6caa5c6b0b4f29d1b524bc669a9ebaf46bf95470621b4ad0a40653cb16f0edec",
  read_file: "55b2b2026e4123ba8d2c493c09b21cf23111fdcc8eb5ebb548853b198c9d681d",
  request_tool: "7059cbd2f5b3e55263d2bd2d4e1ceeb6ea4c3ab23b6d776faaa2a12aae5cc1a8",
  request_toolset: "27474097f667630111cc67eecd6f9fe7b764a824b94ee3853d88e1794318c5ef",
  run_cmd: "076b416c1c6c58370a661506cc67e6b3d38b77e5dcd6ec607fe3c0253a19e9bd",
  search_corpus: "13e870765aa5be788a47bfc6939c95076465081306b50ada62579ceea4cbe623",
  todo: "588c94fb3cdfc020126c64d2e8a698e7d0cf65d22570ea222b08edb6d165b402",
  web_fetch: "a98efb208fe6ba9d4d8d2c241a6076a393c2e7f08f282913396880f4af625d2a",
  write_file: "2f511652a43bc187e716a5a599b99db4b0af5276ca586e6f10f2dfbc39421c49",
} as const;

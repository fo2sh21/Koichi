import { expect, test } from "bun:test";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";

const ctx = { cwdAbs: process.cwd() };

test("every abbreviation of PowerShell's encoded-command flags is denied", () => {
  for (const flag of ["-e", "-ec", "-en", "-enc", "-enco", "-EncodedC", "-EncodedCommand", "-ea", "-EncodedArguments", "/enc"]) {
    expect(channelDenyReason(["powershell", flag, "ZQBjAGgAbwA="], ctx)).toContain("keystore");
    expect(channelDenyReason(["pwsh", flag, "ZQBjAGgAbwA="], ctx)).toContain("keystore");
  }
});

test("other PowerShell flags starting with e are not treated as encoded", () => {
  expect(channelDenyReason(["powershell", "-ExecutionPolicy", "Bypass", "-File", "x.ps1"], ctx)).toBeNull();
  expect(channelDenyReason(["pwsh", "-ex", "Bypass", "-File", "x.ps1"], ctx)).toBeNull();
});

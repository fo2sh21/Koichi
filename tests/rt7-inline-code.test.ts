import { describe, expect, test } from "bun:test";
import { commandNamesThirdParty } from "../src/context/ledger/tool-rules.ts";

describe("rt7-inline-code (#344)", () => {
  test("flags inline code with preceding flags, combined flags, --eval=, quoted exe, and -enc", () => {
    const cases = [
      'node --no-warnings -e "console.log(1)"',
      'bun --smol -e "console.log(1)"',
      'python3 -u -c "print(1)"',
      'bash -lc "echo hi"',
      'sh -ec "echo hi"',
      'node --eval="console.log(1)"',
      '"node" -e "console.log(1)"',
      'pwsh -NoProfile -Command "Get-Item x"',
      'powershell -enc "QQ=="',
      'cmd /d /c "echo hi"',
      'deno --allow-all eval "console.log(1)"',
    ];
    const missed = cases.filter((cmd) => !commandNamesThirdParty(cmd));
    expect(missed).toEqual([]);
  });

  test("does not falsely flag non-inline interpreter commands", () => {
    const cases = [
      "sh -e script.sh",
      "node -r ./preload.js script.js",
      "bun -r ./preload.ts script.ts",
      "php -c php.ini script.php",
      "ruby -r json script.rb",
    ];
    const flagged = cases.filter((cmd) => commandNamesThirdParty(cmd));
    expect(flagged).toEqual([]);
  });
});

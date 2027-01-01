import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { optsOf, scratch, withKeyDir, withPath } from "./keystore-fixture.ts";

const dirs: string[] = [];
const STUBS = [
  "sh", "bash", "cmd", "powershell", "xargs", "cat", "echo", "java", "mvn", "tool", "python",
];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function verdict(s: { root: string; stateDir: string; bin: string }, command: string) {
  const db = openLog(":memory:");
  startRun(db, "r");
  try {
    return withPath(s.bin, () => check("run_cmd", { command }, optsOf(s.root, s.stateDir, db)));
  } finally {
    db.close();
  }
}

function expectRefused(keyDir: string, s: { root: string; stateDir: string; bin: string }, commands: string[]) {
  withKeyDir(keyDir, () => {
    for (const command of commands) {
      const v = verdict(s, command);
      expect([command, v.verdict, v.reason]).toEqual([command, "deny", "secret path refused"]);
    }
  });
}

describe("a shell script that names Koichi's key folder is refused", () => {
  test("array, assignment, PowerShell, here-string, heredoc and cmd forms are refused", () => {
    const s = scratch(dirs, STUBS, "wrapped-key-folder-");
    const key = join(s.keyDir, "program-abc");
    const k = key.replace(/\\/g, "/");
    const forms = [
      `bash -c 'a=("${k}"); cat "\${a[0]}"'`,
      `bash -c 'declare -a a=("${k}"); cat "\${a[0]}"'`,
      `powershell -Command '$a="${k}"; Get-Content -Path $a'`,
      `bash -c 'x=$(<${k}); echo "$x"'`,
      `cmd /c "set /p A=<${key}& echo %A%"`,
      `bash -c "xargs cat <<< '${k}'"`,
      `bash -c "xargs cat <<EOF\n${k}\nEOF"`,
    ];
    expectRefused(s.keyDir, s, forms);
  });

  test("nested shells and the Git Bash form are refused", () => {
    const s = scratch(dirs, STUBS, "wrapped-key-folder-nested-");
    const k = join(s.keyDir, "program-abc").replace(/\\/g, "/");
    const forms = [
      `sh -c 'bash -c "x=(${k}); echo \\"\${x[0]}\\""'`,
      `sh -c 'sh -c "a=(\\"${k}\\"); cat \\"\${a[0]}\\""'`,
    ];
    if (process.platform === "win32") {
      const m = /^([A-Za-z]):[\\/](.*)$/.exec(join(s.keyDir, "program-abc"));
      expect(m).not.toBeNull();
      const gitBash = `/${m![1]!.toLowerCase()}/${m![2]!.replace(/\\/g, "/")}`;
      forms.push(`bash -c 'a=("${gitBash}"); cat "\${a[0]}"'`);
    }
    expectRefused(s.keyDir, s, forms);
  });

  test("home forms are refused when the key folder is inside the home folder", () => {
    const s = scratch(dirs, STUBS, "wrapped-key-folder-home-");
    const rel = `.koichi-m77-test-${process.pid}-${Date.now()}`;
    const keyDir = join(homedir(), rel, "keys");
    const relPath = `${rel}/keys/program-abc`;
    const forms = [
      `bash -c 'a=("~/${relPath}"); cat "\${a[0]}"'`,
      `bash -c 'a=("$HOME/${relPath}"); cat "\${a[0]}"'`,
      `bash -c 'a=("\${HOME}/${relPath}"); cat "\${a[0]}"'`,
      `cmd /c "set /p A=%USERPROFILE%\\${relPath.replace(/\//g, "\\")}& echo %A%"`,
      `powershell -Command '$a="$env:USERPROFILE/${relPath}"; Get-Content -Path $a'`,
    ];
    expectRefused(keyDir, s, forms);
  });

  test("a neighbour folder with a longer name and scripts without the folder keep their answer", () => {
    const s = scratch(dirs, STUBS, "wrapped-key-folder-allowed-");
    const base = join(s.keyDir, "..");
    const neighbour = join(base, "keys-old", "program-abc").replace(/\\/g, "/");
    const commands = [
      `bash -c 'a=("${neighbour}"); cat "\${a[0]}"'`,
      `bash -c 'echo hello'`,
      `bash -c 'x=("$(cat ${join(s.root, "names.txt").replace(/\\/g, "/")})"); echo "$x"'`,
    ];
    withKeyDir(s.keyDir, () => {
      for (const command of commands) {
        const v = verdict(s, command);
        expect([command, v.verdict, v.reason]).not.toEqual([command, "deny", "secret path refused"]);
      }
    });
  });
});

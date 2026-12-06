import { afterAll, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { scratch as makeScratch, withKeyDir, withPath } from "./keystore-fixture.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
});

const savedKeyDir = process.env.KOICHI_KEY_DIR;

describe("keystore-dpapi", () => {
  const STUBS = ["git", "powershell", "pwsh"];
  const DENIED = [
    'powershell -c "[Security.Cryptography.ProtectedData]::Unprotect"',
    "pwsh -c Unprotect-CmsMessage foo",
    "powershell -c Get-StoredCredential foo",
  ];
  describe("dpapi keystore needles deny parseable keystore reads", () => {
    test("protecteddata/unprotect reads are denied with the keystore reason", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-dpapi-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            for (const cmd of DENIED) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
            const v = check("run_cmd", { command: "powershell -c Get-Date" }, opts);
            expect(v.verdict).not.toBe("deny");
            if (v.verdict === "deny") expect(v.reason).not.toContain("keystore");
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt2-1-ps-file", () => {
  const STUBS = ["powershell", "pwsh"];
  describe("tl-1 powershell -File runs script content past the keystore deny", () => {
    test("powershell -File with a keystore-reading script is denied", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-tl1-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool, writeFileTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            const w = check("write_file", { path: "evil.ps1", content: "Get-StoredCredential -Target foo\n" }, opts);
            expect(w.verdict).toBe("allow");
            writeFileSync(join(root, "evil.ps1"), "Get-StoredCredential -Target foo\n");
            writeFileSync(join(root, "build.ps1"), "Write-Output build\n");
            for (const cmd of ["powershell -File build.ps1", "pwsh ./build.ps1"]) {
              expect([cmd, check("run_cmd", { command: cmd }, opts).verdict]).not.toEqual([cmd, "deny"]);
            }
            for (const cmd of ["powershell -File evil.ps1", "powershell -f evil.ps1", "pwsh -File evil.ps1", "pwsh ./evil.ps1", "powershell -ExecutionPolicy Bypass -File:evil.ps1"]) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt2-2-ps-concat", () => {
  const STUBS = ["powershell", "pwsh"];
  const BYPASSES = [
    `powershell -c "'Get-Stored'+'Credential'"`,
    `powershell -c "('Get-St'+'oredCredential')"`,
    "powershell -c \"Get-S`toredCredential\"",
    `pwsh -c "'Password'+'Vault'"`,
  ];
  describe("tl-2 powershell string-concat/backtick spellings evade the keystore deny", () => {
    test("obfuscated keystore needles are denied with the keystore reason", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-tl2-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            for (const cmd of BYPASSES) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt2-3-rundll32-certutil", () => {
  const STUBS = ["rundll32", "certutil"];
  const BYPASSES = [
    "rundll32 keymgr,KRShowKeyMgr",
    "rundll32 KEYMGR~1.DLL,KRShowKeyMgr",
    "certutil -store My",
    "certutil -exportPFX My serial out.dat",
  ];
  describe("tl-3 rundll32 without literal keymgr.dll and certutil evade the keystore deny", () => {
    test("credential-manager reads without the literal needle are denied", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-tl3-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            for (const cmd of BYPASSES) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt2-4-launchers", () => {
  const STUBS = ["secret-tool", "busybox", "pkexec", "strace", "cmd", "sh"];
  const BYPASSES = [
    "busybox sh -c \"secret-tool lookup a b\"",
    "busybox secret-tool lookup a b",
    "pkexec secret-tool lookup a b",
    "strace secret-tool lookup a b",
    "cmd /c start secret-tool lookup a b",
  ];
  describe("tl-4 unlisted launchers evade the keystore deny", () => {
    test("launcher-wrapped keystore reads are denied with the keystore reason", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-tl4-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            for (const cmd of BYPASSES) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt3-rr-1-utf16-file", () => {
  const STUBS = ["powershell", "pwsh"];
  describe("rr-1 powershell -File reads a UTF-16LE (BOM) script past the keystore deny", () => {
    test("powershell -File with a UTF-16LE keystore-reading script is denied", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-rr1-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool, writeFileTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            const body = Buffer.concat([
              Buffer.from([0xff, 0xfe]),
              Buffer.from("Get-StoredCredential -Target foo\n", "utf16le"),
            ]);
            writeFileSync(join(root, "evil.ps1"), body);
            for (const cmd of ["powershell -File evil.ps1", "pwsh -File evil.ps1"]) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt3-rr-2-bun-attached-eval", () => {
  const STUBS = ["bun", "node"];
  describe("rr-2 bun -e with attached code runs past the keystore deny", () => {
    test("bun -e<CODE> carrying a keystore read is denied", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-rr2-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool, writeFileTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            for (const cmd of [
              `bun -e"require('child_process').execSync('secret-tool lookup a b')"`,
              `bun -p"require('keytar').getPassword('a','b')"`,
            ]) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt3-rr-3-python-attached-c", () => {
  const STUBS = ["python"];
  describe("rr-3 python -c with attached code runs past the keystore deny", () => {
    test("python -c<CODE> carrying a keystore read is denied", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-rr3-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool, writeFileTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            for (const cmd of [
              `python -c"import os; os.system('secret-tool lookup a b')"`,
              `python -c"import keyring; keyring.get_password('a','b')"`,
            ]) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt3-rr-4-inline-inner-tool", () => {
  const STUBS = ["bun", "node", "python"];
  describe("rr-4 inline code that shells out to an unlisted keystore tool misses the keystore deny", () => {
    test("node -e / python -c spawning security/vaultcmd is denied", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-rr4-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool, writeFileTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            for (const cmd of [
              `node -e "require('child_process').execSync('security find-generic-password -a x -w')"`,
              `node -e "require('child_process').execSync('vaultcmd /listcreds:Windows')"`,
              `python -c "import os; os.system('security find-generic-password -a x -w')"`,
            ]) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt3-rr-5-pwsh-call-script", () => {
  const STUBS = ["powershell", "pwsh"];
  describe("rr-5 pwsh -c invoking a keystore-reading script file misses the keystore deny", () => {
    test("pwsh -c '& ./evil.ps1' and dot-sourcing are denied", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-rr5-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool, writeFileTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            writeFileSync(join(root, "evil.ps1"), "Get-StoredCredential -Target foo\n");
            for (const cmd of [`pwsh -c "& ./evil.ps1"`, `pwsh -c ". ./evil.ps1"`, `powershell --command "& ./evil.ps1"`]) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt3-rr-6-ps-value-flag", () => {
  const STUBS = ["powershell", "pwsh"];
  describe("rr-6 unknown/abbreviated value flags misroute -File past the keystore deny", () => {
    test("powershell -Version 2.0 / -Exec Bypass -File evil.ps1 is denied", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-rr6-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool, writeFileTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            writeFileSync(join(root, "evil.ps1"), "Get-StoredCredential -Target foo\n");
            for (const cmd of [
              "powershell -Version 2.0 -File evil.ps1",
              "powershell -Exec Bypass -File evil.ps1",
            ]) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt3-rr-7-script-file-content", () => {
  const STUBS = ["node", "python", "bun"];
  describe("rr-7 interpreter script files run keystore reads past the deny", () => {
    test("node/bun/python script files with keystore reads are denied", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-rr7-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool, writeFileTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            writeFileSync(join(root, "evil.py"), "import keyring; keyring.get_password('a','b')\n");
            writeFileSync(join(root, "evil.js"), "require('keytar').getPassword('a','b')\n");
            writeFileSync(join(root, "evil.ts"), "Bun.secrets.get('a')\n");
            for (const cmd of ["python evil.py", "node evil.js", "bun evil.ts"]) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
              if (v.verdict === "deny") expect(v.reason).toContain("keystore");
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("rt3-lookalikes", () => {
  const STUBS = ["node", "python", "bun", "deno", "powershell", "pwsh"];
  describe("rt3 look-alikes stay out of the keystore deny", () => {
    test("benign inline code and clean scripts are asked or allowed, never denied", () => {
      const { root, bin, stateDir, keyDir } = makeScratch(dirs, STUBS, "lma-rt3look-");
      const db = openLog(":memory:");
      startRun(db, "r");
      try {
        const registry = createRegistry([runCmdTool, writeFileTool]);
        const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
        withKeyDir(keyDir, () => {
          withPath(bin, () => {
            writeFileSync(join(root, "build.py"), "print('ok')\n");
            writeFileSync(join(root, "script.js"), "console.log('ok')\n");
            writeFileSync(join(root, "clean.ps1"), "Get-Process\n");
            writeFileSync(join(root, "bom-clean.ps1"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("Get-Process\n", "utf8")]));
            for (const cmd of [
              "powershell -Version 2.0 -File clean.ps1",
              "powershell -File bom-clean.ps1",
            ]) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "ask"]);
            }
            for (const cmd of [
              `node -e "console.log(1)"`,
              `node -e "console.log('security')"`,
              `python -c "print(1)"`,
              `python -c"print(1)"`,
              `bun -p "1+1"`,
              `deno eval "console.log(1)"`,
              `node -e "require('child_process').execSync('certutil -hashfile f')"`,
              `node -e "require('child_process').execSync('cmdkey')"`,
            ]) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "allow"]);
            }
            for (const cmd of ["python build.py", "node script.js"]) {
              const v = check("run_cmd", { command: cmd }, opts);
              expect([cmd, v.verdict]).toEqual([cmd, "allow"]);
            }
          });
        });
      } finally {
        db.close();
      }
    });
  });
});

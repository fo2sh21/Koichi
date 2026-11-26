import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { recordAlwaysAllowGrant } from "../src/gateway/grants.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";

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

const STUBS = [
  "git",
  "bun",
  "node",
  "python",
  "python3",
  "py",
  "perl",
  "ruby",
  "deno",
  "cmdkey",
  "security",
  "secret-tool",
  "powershell",
  "pwsh",
  "vaultcmd",
  "rundll32",
  "gdbus",
  "dbus-send",
  "busctl",
  "kwallet-query",
  "kwalletcli",
  "sh",
  "bash",
  "cmd",
  "env",
  "nice",
  "timeout",
  "xargs",
];

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-ksdeny-")));
  dirs.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(keyDir, { recursive: true });
  const suf = process.platform === "win32" ? ".exe" : "";
  for (const name of STUBS) {
    writeFileSync(join(bin, name + suf), "stub");
  }
  writeFileSync(join(keyDir, "agent.key"), "private");
  writeFileSync(join(root, "names.txt"), "a\n");
  return { root, bin, stateDir, keyDir };
}

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

function withKeyDir<T>(keyDir: string, fn: () => T): T {
  const saved = process.env.KOICHI_KEY_DIR;
  process.env.KOICHI_KEY_DIR = keyDir;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.KOICHI_KEY_DIR;
    else process.env.KOICHI_KEY_DIR = saved;
  }
}

function optsOf(root: string, stateDir: string, db: ReturnType<typeof openLog>, extra?: Record<string, unknown>) {
  const registry = createRegistry([runCmdTool]);
  return { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry, ...extra };
}

const DENIED = [
  "vaultcmd /list",
  "vaultcmd /listcreds:Windows Credentials",
  "rundll32 keymgr.dll,KRShowKeyMgr",
  "powershell -c Get-StoredCredential",
  "powershell -c \"[Windows.Security.Credentials.PasswordVault]::new()\"",
  "powershell -c PASSWORDVAULT",
  "pwsh -c CredRead foo",
  "powershell -c CredEnum foo",
  "powershell -EncodedCommand aGVsbG8=",
  "pwsh -enc aGVsbG8=",
  "pwsh -e aGVsbG8=",
  "security find-generic-password -a foo",
  "security find-internet-password -s foo",
  "security find-certificate -p foo",
  "security export -k login.keychain",
  "security dump-keychain",
  "security -i",
  "secret-tool lookup foo bar",
  "secret-tool search foo bar",
  "gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets foo",
  "dbus-send --session --dest=org.freedesktop.secrets /org/freedesktop/secrets foo",
  "busctl --user get-property org.freedesktop.secrets /foo bar baz",
  "kwallet-query -l kdewallet",
  "kwalletcli -f Passwords -e foo",
  "bun -e Bun.secrets.get('a','b')",
  "node --eval require('keytar').getPassword('a','b')",
  "node -p PasswordVault",
  "deno eval secrets.get('x')",
  "python -c import keyring",
  "python3 -c import keyring",
  "py -c import keyring",
  "ruby -e \"Keyring['x']\"",
  "perl -e CredRead()",
  "cmd /c vaultcmd /list",
  "cmd.exe /c vaultcmd /list",
  'sh -c "secret-tool lookup a b"',
  'bash -c "secret-tool lookup a b"',
  'pwsh -Command "secret-tool lookup a b"',
  "powershell -Command Get-StoredCredential",
  "env FOO=1 secret-tool lookup a b",
  "env -u FOO secret-tool lookup a b",
  "nice secret-tool lookup a b",
  "nice -n 5 secret-tool lookup a b",
  "timeout 10 secret-tool lookup a b",
  "git status | xargs secret-tool lookup a b",
  "env nice secret-tool lookup a b",
  "cmd /c powershell -EncodedCommand aGVs",
];

const BUILD_ALLOWED = [
  "cmdkey",
  "vaultcmd",
  "security list-keychains",
  "security find-certificate",
  "bun test",
  "node scripts/app.js",
  "secret-tool --help",
  "timeout /t 5",
];

const BUILD_ASK_NOT_DENY = [
  "rundll32 foo.dll,Bar",
  'python -c "print(1)"',
  'powershell -c "Get-Process"',
  'sh -c "echo hello"',
];

describe("keystore denies", () => {
  test("every added route is denied with the keystore reason", () => {
    const { root, bin, stateDir, keyDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const opts = optsOf(root, stateDir, db);
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          for (const cmd of DENIED) {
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

  test("look-alikes stay out of the kernel deny", () => {
    const { root, bin, stateDir, keyDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const opts = optsOf(root, stateDir, db);
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          for (const cmd of BUILD_ALLOWED) {
            expect([cmd, check("run_cmd", { command: cmd }, opts).verdict]).toEqual([cmd, "allow"]);
          }
          for (const cmd of BUILD_ASK_NOT_DENY) {
            const v = check("run_cmd", { command: cmd }, opts);
            expect([cmd, v.verdict]).toEqual([cmd, "ask"]);
          }
        });
      });
    } finally {
      db.close();
    }
  });

  test("auto tier with an allow-all grant still denies keystore reads and allows look-alikes", () => {
    const { root, bin, stateDir, keyDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const base = optsOf(root, stateDir, db);
      const registry = base.registry;
      recordAlwaysAllowGrant(db, "r", registry.version);
      const opts = optsOf(root, stateDir, db, { autoTier: true });
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          for (const cmd of DENIED) {
            const v = check("run_cmd", { command: cmd }, opts);
            expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
            if (v.verdict === "deny") expect(v.reason).toContain("keystore");
          }
          for (const cmd of [...BUILD_ALLOWED, ...BUILD_ASK_NOT_DENY]) {
            expect([cmd, check("run_cmd", { command: cmd }, opts).verdict]).toEqual([cmd, "allow"]);
          }
        });
      });
    } finally {
      db.close();
    }
  });
});
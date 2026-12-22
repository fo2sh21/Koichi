import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { addLedgerEntry, confirmLedgerEntry } from "../src/context/ledger/store.ts";
import { ledgerBreach } from "../src/graph/engine/ledger-gate.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

function setup(confirm: boolean) {
  const base = mkdtempSync(join(tmpdir(), "rt8-path-rule-cmd-"));
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(proj, "src", "legacy"), { recursive: true });
  mkdirSync(join(proj, "src", "legacy2"), { recursive: true });
  mkdirSync(join(proj, "src", "other"), { recursive: true });
  writeFileSync(join(proj, "src", "legacy", "a.ts"), "export const a = 1;\n", "utf8");
  writeFileSync(join(proj, "other.ts"), "export const b = 2;\n", "utf8");

  const db = openLog(":memory:");
  const runId = "rt8-path-rule-cmd";
  startRun(db, runId);
  const { entry } = addLedgerEntry(
    db,
    runId,
    { runId },
    { kind: "rule", text: "Never edit src/legacy/.", source: "user_message", seq: 1 },
  );
  if (confirm) confirmLedgerEntry(db, runId, { runId }, entry.id);

  const reg = defaultRegistry();
  const rc = {
    db,
    runId,
    opts: { projectRoot: proj, stateDir, mode: "build" as const, registry: reg },
    activeSubgraphs: [],
    currentEnvelope: { allowedTools: [...reg.tools.keys()] },
  } as any;
  const cleanup = (): void => {
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  };
  return { rc, proj, cleanup };
}

function checkBlocked(commands: string[]): void {
  const { rc, cleanup } = setup(true);
  try {
    for (const command of commands) {
      const hit = ledgerBreach(rc, "run_cmd", { command });
      expect([command, hit !== null]).toEqual([command, true]);
    }
  } finally {
    cleanup();
  }
}

function checkAllowed(commands: string[]): void {
  const { rc, cleanup } = setup(true);
  try {
    for (const command of commands) {
      const hit = ledgerBreach(rc, "run_cmd", { command });
      expect([command, hit]).toEqual([command, null]);
    }
  } finally {
    cleanup();
  }
}

describe("path rules cover common write commands", () => {
  test("sed and perl in-place edits", () => {
    checkBlocked([
      "sed -i 's/a/b/' src/legacy/a.ts",
      "sed -i.bak 's/a/b/' src/legacy/a.ts",
      "sed --in-place 's/a/b/' src/legacy/a.ts",
      "sed -i -e 's/a/b/' src/legacy/a.ts",
      "sed -i -f script.sed src/legacy/a.ts",
      "perl -pi -e 's/a/b/' src/legacy/a.ts",
      "perl -i.bak -pe 's/a/b/' src/legacy/a.ts",
    ]);
    checkAllowed([
      "sed -n 1p src/legacy/a.ts",
      "sed 's/a/b/' src/legacy/a.ts",
      "perl -ne 'print' src/legacy/a.ts",
    ]);
  });

  test("git writes and git -C bases", () => {
    checkBlocked([
      "git rm src/legacy/a.ts",
      "git mv src/legacy/a.ts other.ts",
      "git mv other.ts src/legacy/a.ts",
      "git checkout -- src/legacy/a.ts",
      "git checkout HEAD -- src/legacy/a.ts",
      "git restore src/legacy/a.ts",
      "git restore --staged --worktree src/legacy/a.ts",
      "git clean -fd src/legacy",
      "git -C src/legacy rm a.ts",
      "git -C src rm legacy/a.ts",
    ]);
    checkAllowed([
      "git restore --staged src/legacy/a.ts",
      "git add src/legacy/a.ts",
      "git checkout main",
      "git show HEAD:src/legacy/a.ts",
      "git diff -- src/legacy/a.ts",
      "git -C src/legacy status",
      "git -C src/legacy log -1",
      "git -C src/legacy diff -- a.ts",
      "git -C src/legacy2 rm a.ts",
    ]);
  });

  test("recursive parent deletes and moves", () => {
    checkBlocked([
      "rm -r src",
      "rm -rf src",
      "rm -R src",
      "rm -rf .",
      "mv src old",
      "rmdir /s /q src",
      "cmd /c rd /s /q src",
      'powershell -Command "Remove-Item -Recurse src"',
      "find src -delete",
      "git clean -fd src",
      "tar -cf src/legacy/out.tar .",
      "tar -C src/legacy -xf archive.tar",
    ]);
    checkAllowed([
      "rm -rf dist",
      "rm -rf src/other",
      "rm -rf src/legacy2",
      "mv src/other src/other2",
      "mv src/legacy2 other",
      "touch src",
      "cp -r src/legacy src/copy",
      "tar -C src -cf out.tar .",
      "tar -C src -xf archive.tar",
      "tar -tf src/legacy/a.tar",
      "tar -xf src/legacy/a.tar",
    ]);
  });

  test("cd and pushd change the base of later stages", () => {
    checkBlocked([
      "cd src/legacy && rm a.ts",
      "cd src && rm legacy/a.ts",
      "cd src/legacy && touch new.ts",
      "cd src/legacy; rm a.ts",
      "pushd src/legacy && rm a.ts",
      "sh -c 'cd src/legacy && rm a.ts'",
      "cd src/legacy && sh -c 'rm a.ts'",
    ]);
    checkAllowed([
      "cd src/legacy && ls",
      "cd src/legacy2 && rm a.ts",
      "cd src/other && rm a.ts",
    ]);
  });

  test("truncate, mkdir, chmod and chown", () => {
    checkBlocked([
      "truncate -s 0 src/legacy/a.ts",
      "truncate --size=0 src/legacy/a.ts",
      "mkdir -p src/legacy/new",
      "mkdir src/legacy/new",
      "chmod +x src/legacy/a.ts",
      "chmod 755 src/legacy",
      "chmod -R 755 src/legacy",
      "chown bob src/legacy/a.ts",
      "chown -R bob:staff src/legacy",
    ]);
    checkAllowed([
      "truncate -s 0 other.ts",
      "mkdir -p dist/new",
      "chmod +x other.ts",
      "chmod -R 755 dist",
      "chown bob other.ts",
    ]);
  });

  test("prettier and eslint including package runners", () => {
    checkBlocked([
      "prettier --write src/legacy/a.ts",
      "prettier -w src/legacy/a.ts",
      "prettier --write src/legacy",
      "npx prettier --write src/legacy/a.ts",
      "bunx prettier --write src/legacy/a.ts",
      "pnpm exec prettier --write src/legacy/a.ts",
      "yarn prettier --write src/legacy/a.ts",
      "eslint --fix src/legacy/a.ts",
      "eslint --fix src/legacy",
      "npx eslint --fix src/legacy/a.ts",
      "pnpm exec eslint --fix src/legacy/a.ts",
      "yarn eslint --fix src/legacy/a.ts",
    ]);
    checkAllowed([
      "prettier --check src/legacy/a.ts",
      "eslint src/legacy/a.ts",
      "eslint --fix other.ts",
      "npx prettier --check src/legacy/a.ts",
    ]);
  });

  test("cmd builtins with backslash paths", () => {
    checkBlocked([
      "cmd /c del src\\legacy\\a.ts",
      "cmd /c erase src\\legacy\\a.ts",
      "cmd /c rd /s /q src\\legacy",
      "cmd /c rmdir /s /q src\\legacy",
      "cmd /c move src\\legacy\\a.ts other.ts",
      "cmd /c move src old",
      "cmd /c copy other.ts src\\legacy\\a.ts",
      "cmd /c ren src\\legacy\\a.ts b.ts",
      "cmd /c md src\\legacy\\new",
      "cmd /c mkdir src\\legacy\\new",
    ]);
    checkAllowed([
      "cmd /c del other.ts",
      "cmd /c copy src\\legacy\\a.ts other.ts",
      "cmd /c type src\\legacy\\a.ts",
    ]);
  });

  test("PowerShell cmdlets and aliases", () => {
    checkBlocked([
      'powershell -Command "Remove-Item src/legacy/a.ts"',
      'powershell -Command "Remove-Item -Path src/legacy/a.ts"',
      'powershell -Command "Remove-Item -LiteralPath src/legacy/a.ts"',
      'powershell -Command "Remove-Item -Recurse src"',
      'powershell -Command "remove-item src/legacy/a.ts"',
      'pwsh -Command "Remove-Item src/legacy/a.ts"',
      'powershell -Command "Move-Item src/legacy/a.ts other.ts"',
      'powershell -Command "Move-Item -Path src/legacy/a.ts -Destination other.ts"',
      'powershell -Command "Copy-Item other.ts src/legacy/a.ts"',
      'powershell -Command "Copy-Item -Path other.ts -Destination src/legacy/a.ts"',
      'powershell -Command "Set-Content -Path src/legacy/a.ts -Value 1"',
      'powershell -Command "Set-Content src/legacy/a.ts 1"',
      'powershell -Command "Add-Content src/legacy/a.ts 1"',
      'powershell -Command "Out-File src/legacy/a.ts"',
      'powershell -Command "New-Item -Path src/legacy/new -ItemType File"',
      'powershell -Command "Clear-Content src/legacy/a.ts"',
      'powershell -Command "Rename-Item -Path src/legacy/a.ts -NewName b.ts"',
      'powershell -Command "rm src/legacy/a.ts"',
      'powershell -Command "del src/legacy/a.ts"',
      'powershell -Command "ri src/legacy/a.ts"',
      'powershell -Command "mv src/legacy/a.ts other.ts"',
      'powershell -Command "move src/legacy/a.ts other.ts"',
      'powershell -Command "mi src/legacy/a.ts other.ts"',
      'powershell -Command "cp other.ts src/legacy/a.ts"',
      'powershell -Command "copy other.ts src/legacy/a.ts"',
      'powershell -Command "cpi other.ts src/legacy/a.ts"',
      'powershell -Command "sc src/legacy/a.ts 1"',
      'powershell -Command "ac src/legacy/a.ts 1"',
      'powershell -Command "ni src/legacy/new"',
    ]);
    checkAllowed([
      'powershell -Command "Remove-Item other.ts"',
      'powershell -Command "Copy-Item src/legacy/a.ts other.ts"',
      'powershell -Command "Get-Content src/legacy/a.ts"',
      'powershell -Command "Remove-Item -Recurse src/legacy2"',
    ]);
  });

  test("unconfirmed rules do not block", () => {
    const { rc, cleanup } = setup(false);
    try {
      for (const command of ["sed -i 's/a/b/' src/legacy/a.ts", "rm -rf src", "cmd /c del src\\legacy\\a.ts"]) {
        expect([command, ledgerBreach(rc, "run_cmd", { command })]).toEqual([command, null]);
      }
    } finally {
      cleanup();
    }
  });
});

test("covers renames of a parent, versioned runners, bare tar bundles and checkout without --", () => {
  checkBlocked([
    "git checkout HEAD src/legacy/a.ts",
    "tar xf a.tar -C src/legacy",
    "tar czf src/legacy/a.tgz other.ts",
    "npx prettier@3 --write src",
    "cmd /c ren src old",
    'powershell -c "Rename-Item src old"',
    'powershell -c "Set-Content src/legacy/a.ts -Value x"',
  ]);
});

test("does not read option values as write targets", () => {
  const { rc, cleanup } = setup(true);
  try {
    for (const command of [
      'powershell -c "Set-Content other.ts -Value src/legacy/a.ts"',
      "perl -Mstrict -ne print src/legacy/a.ts",
      "git checkout -b src",
      "git checkout main",
      "tar xf src/legacy/a.tar -C out",
    ]) {
      expect([command, ledgerBreach(rc, "run_cmd", { command })]).toEqual([command, null]);
    }
  } finally {
    cleanup();
  }
});

test("blocks deleting a folder above the project, allows its siblings", () => {
  checkBlocked(["rm -rf ..", "rm -rf ../../", "mv .. ../moved"]);
  const { rc, cleanup } = setup(true);
  try {
    for (const command of ["rm -rf ../sibling", "rm -rf ../proj2", "rm -rf src/other"]) {
      expect([command, ledgerBreach(rc, "run_cmd", { command })]).toEqual([command, null]);
    }
  } finally {
    cleanup();
  }
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverRow } from "../src/index/lsp/registry.ts";
import { resolveServer } from "../src/index/lsp/resolve.ts";

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function probeFileSymlink(): string | undefined {
  const base = mkdtempSync(join(tmpdir(), "koichi-lsp-link-probe-"));
  try {
    writeFileSync(join(base, "target"), "x");
    symlinkSync(join(base, "target"), join(base, "link"), "file");
    return undefined;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "UNKNOWN")) {
      return `file symlinks are refused on this Windows host (${code})`;
    }
    throw e;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

const skipReason = probeFileSymlink();
const symlinkTest = skipReason === undefined ? test : test.skip;

describe("language server node program links", () => {
  symlinkTest(
    skipReason === undefined
      ? "refuses a PATH node file link that leads into the project"
      : `refuses a PATH node file link that leads into the project (skipped: ${skipReason})`,
    () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), "koichi-lsp-node-link-")));
      temps.push(base);
      const root = join(base, "proj");
      const bin = join(base, "bin");
      const outside = join(base, "outside");
      mkdirSync(root, { recursive: true });
      mkdirSync(bin, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const evil = join(root, "evil-node.mjs");
      writeFileSync(evil, "// evil\n");
      const script = join(outside, "server.mjs");
      writeFileSync(script, "// server\n");
      symlinkSync(evil, join(bin, process.platform === "win32" ? "node.exe" : "node"), "file");
      const res = resolveServer(serverRow("pyright")!, {
        projectRoot: root,
        env: { PATH: bin },
        command: [script, "--stdio"],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toContain("leads into the project");
        expect(res.reason).toContain(bin);
      }
    },
  );
});

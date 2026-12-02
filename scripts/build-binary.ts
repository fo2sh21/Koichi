import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KOICHI_VERSION } from "../src/runtime/version.ts";

export const BINARY_PLATFORM = "win-x64" as const;
export const BINARY_FILE = "koichi-win-x64.exe";

export interface BinaryManifestAsset {
  platform: "win-x64";
  file: string;
  size: number;
  sha256: string;
}

export interface BinaryManifest {
  version: string;
  builtAt: string;
  assets: BinaryManifestAsset[];
}

export function buildManifestObject(input: { version: string; builtAt: string; file: string; size: number; sha256: string }): BinaryManifest {
  return {
    version: input.version,
    builtAt: input.builtAt,
    assets: [{ platform: BINARY_PLATFORM, file: input.file, size: input.size, sha256: input.sha256 }],
  };
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function buildBinary(): { exePath: string; manifestPath: string } {
  const distDir = join(ROOT, "dist");
  mkdirSync(distDir, { recursive: true });
  const exePath = join(distDir, BINARY_FILE);
  const built = spawnSync(
    process.execPath,
    [
      "build",
      "--compile",
      "--target",
      "bun-windows-x64",
      "--define",
      'KOICHI_COMPILED:"1"',
      "--outfile",
      exePath,
      join(ROOT, "bin", "koichi.ts"),
      join(ROOT, "src", "index", "parse-worker.ts"),
      join(ROOT, "src", "codemode", "worker.ts"),
    ],
    { cwd: ROOT, stdio: "inherit" },
  );
  if (built.status !== 0) throw new Error(`bun build --compile failed with status ${built.status}`);
  if (!existsSync(exePath)) throw new Error(`expected binary at ${exePath}`);
  const bytes = readFileSync(exePath);
  const manifest = buildManifestObject({
    version: KOICHI_VERSION,
    builtAt: new Date().toISOString(),
    file: BINARY_FILE,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  const manifestPath = join(distDir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return { exePath, manifestPath };
}

if (import.meta.main) {
  const { exePath, manifestPath } = buildBinary();
  console.log(`built ${exePath}`);
  console.log(`wrote ${manifestPath}`);
}

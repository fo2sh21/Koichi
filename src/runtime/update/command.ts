import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { loadOperatorConfig } from "../../config/trust.ts";
import { EXIT_CODES } from "../exec/exec.ts";
import { isCompiled } from "../compiled.ts";
import { KOICHI_VERSION } from "../version.ts";
import { settleDaemonForUpdate, type DaemonSettleResult } from "./daemon.ts";
import { downloadAsset, type FetchBytes } from "./download.ts";
import { compareSemver, currentPlatform, pickAsset, resolveManifest, type FetchJson } from "./manifest.ts";
import { swapExecutable } from "./swap.ts";

export const UPDATE_USAGE = "usage: koichi update [--check] [--manifest-url url] [--yes] [--state-dir dir]";

export interface UpdateCheckOutput {
  mode: "check";
  current: string;
  latest: string;
  upToDate: boolean;
  source: string;
  manifestUrl: string;
  asset?: { platform: string; file: string; size: number };
  downloadUrl?: string;
}

export interface UpdateDoneOutput {
  mode: "update";
  previous: string;
  updatedTo: string;
  source: string;
  manifestUrl: string;
  asset: { platform: string; file: string; size: number };
  oldExecutable: string;
  daemon: { action: string; message: string };
}

export interface UpdateCommandDeps {
  fetchJson?: FetchJson;
  fetchFn?: FetchBytes;
  configManifestUrl?: string;
  loadConfigManifestUrl?: (stateDir: string) => string | undefined;
  compiled?: boolean;
  currentVersion?: string;
  platform?: string;
  exePath?: string;
  confirm?: (message: string) => Promise<boolean>;
  settleDaemon?: (stateDir: string) => Promise<DaemonSettleResult>;
  stdout?: (s: string) => void;
}

function defaultLoadConfigManifestUrl(stateDir: string): string | undefined {
  return loadOperatorConfig({ stateDir, projectRoot: process.cwd() }).config.update?.manifestUrl;
}

function stdinConfirm(message: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<boolean>((resolve) => {
    rl.question(message, (answer: string) => {
      rl.close();
      const t = answer.trim().toLowerCase();
      resolve(t === "y" || t === "yes");
    });
  });
}

export async function runUpdateCommand(
  argv: string[],
  opts: { stateDir?: string } = {},
  deps: UpdateCommandDeps = {},
): Promise<{ exitCode: number; output: UpdateCheckOutput | UpdateDoneOutput }> {
  const args = [...argv];
  const getFlag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
    return undefined;
  };
  const hasFlag = (name: string): boolean => args.includes(name);
  for (const a of args) {
    if (a.startsWith("--") && !["--check", "--manifest-url", "--yes", "--state-dir"].includes(a)) {
      throw new Error(UPDATE_USAGE);
    }
  }
  const check = hasFlag("--check");
  const yes = hasFlag("--yes");
  const flagUrl = getFlag("--manifest-url");
  const stateDir = getFlag("--state-dir") ?? opts.stateDir;
  if (flagUrl !== undefined && flagUrl.trim().length === 0) throw new Error(UPDATE_USAGE);
  if (stateDir === undefined || stateDir.length === 0) throw new Error(UPDATE_USAGE);

  const current = deps.currentVersion ?? KOICHI_VERSION;
  const configUrl =
    deps.configManifestUrl !== undefined ? deps.configManifestUrl : (deps.loadConfigManifestUrl ?? defaultLoadConfigManifestUrl)(stateDir);
  if (configUrl !== undefined && configUrl.trim().length === 0) throw new Error("update.manifestUrl must be a non-empty string");
  const resolved = await resolveManifest({
    ...(flagUrl !== undefined ? { flagUrl } : {}),
    ...(configUrl !== undefined ? { configUrl } : {}),
    ...(deps.fetchJson !== undefined ? { fetchJson: deps.fetchJson } : {}),
  });
  const cmp = compareSemver(resolved.manifest.version, current);
  const out = deps.stdout ?? ((s: string) => process.stdout.write(s));

  if (cmp <= 0) {
    return {
      exitCode: EXIT_CODES.SUCCESS,
      output: {
        mode: "check",
        current,
        latest: resolved.manifest.version,
        upToDate: true,
        source: resolved.source,
        manifestUrl: resolved.manifestUrl,
      },
    };
  }

  const platform = deps.platform ?? currentPlatform();
  const asset = pickAsset(resolved.manifest, platform);
  const downloadUrl = new URL(asset.file, resolved.assetBaseUrl).href;

  if (check) {
    return {
      exitCode: EXIT_CODES.SUCCESS,
      output: {
        mode: "check",
        current,
        latest: resolved.manifest.version,
        upToDate: false,
        source: resolved.source,
        manifestUrl: resolved.manifestUrl,
        asset: { platform: asset.platform, file: asset.file, size: asset.size },
        downloadUrl,
      },
    };
  }

  if ((deps.compiled ?? isCompiled()) !== true) {
    throw new Error("update requires a compiled binary (KOICHI_COMPILED=1); refusing to replace a dev binary");
  }

  const confirm = deps.confirm ?? stdinConfirm;
  if (!yes) {
    const ok = await confirm(
      `Download v${resolved.manifest.version} (${asset.file}, ${asset.size} bytes) and replace the current binary? [y/N] `,
    );
    if (!ok) throw new Error("update cancelled (pass --yes to confirm non-interactively)");
  }

  const exePath = deps.exePath ?? process.execPath;
  const destPath = join(dirname(exePath), `.koichi-update-${process.pid}.tmp`);
  out(`downloading v${resolved.manifest.version} (${asset.size} bytes)...\n`);
  await downloadAsset({
    url: downloadUrl,
    expectedSize: asset.size,
    sha256: asset.sha256,
    destPath,
    ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
  });
  out("download verified; installing...\n");
  const swapped = await swapExecutable({ exePath, downloadedPath: destPath });

  const settle = deps.settleDaemon ?? ((dir: string) => settleDaemonForUpdate(dir));
  const daemon = await settle(stateDir);
  return {
    exitCode: EXIT_CODES.SUCCESS,
    output: {
      mode: "update",
      previous: current,
      updatedTo: resolved.manifest.version,
      source: resolved.source,
      manifestUrl: resolved.manifestUrl,
      asset: { platform: asset.platform, file: asset.file, size: asset.size },
      oldExecutable: swapped.oldPath,
      daemon: { action: daemon.action, message: daemon.message },
    },
  };
}

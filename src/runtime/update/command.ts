import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { loadOperatorConfig } from "../../config/trust.ts";
import { assertHttpsOrLoopback } from "../../config/update-url.ts";
import { isCompiled } from "../compiled.ts";
import { KOICHI_VERSION } from "../version.ts";
import { settleDaemonForUpdate, type DaemonSettleResult } from "./daemon.ts";
import { downloadAsset, type FetchBytes } from "./download.ts";
import {
  compareSemver,
  currentPlatform,
  isGithubUrl,
  pickAsset,
  resolveGithubToken,
  resolveManifest,
  type FetchJson,
} from "./manifest.ts";
import { swapExecutable } from "./swap.ts";

export const UPDATE_USAGE = "usage: koichi update [--check] [--manifest-url url] [--yes] [--state-dir dir]";

export function updateTempPath(exePath: string): string {
  return join(dirname(exePath), `.koichi-update-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
}

export const UPDATE_EXIT = { SUCCESS: 0, FAILED: 1, USAGE: 2, NOT_COMPILED: 3, AVAILABLE: 10 } as const;

export interface UpdateCheckOutput {
  mode: "check";
  current: string;
  latest: string;
  upToDate: boolean;
  source: string;
  manifestUrl: string;
  asset?: { platform: string; file: string; size: number };
  downloadUrl?: string;
  note?: string;
}

export interface UpdateDoneOutput {
  mode: "update";
  previous: string;
  updatedTo: string;
  source: string;
  manifestUrl: string;
  asset: { platform: string; file: string; size: number };
  oldExecutable: string | null;
  daemon: { action: string; message: string };
}

export interface UpdateErrorOutput {
  mode: "error";
  message: string;
}

export interface UpdateCommandDeps {
  fetchJson?: FetchJson;
  fetchFn?: FetchBytes;
  configManifestUrl?: string;
  loadConfigManifestUrl?: (stateDir: string) => string | undefined;
  getToken?: () => Promise<string | undefined>;
  env?: Record<string, string | undefined>;
  runGhAuthToken?: () => string;
  compiled?: boolean;
  currentVersion?: string;
  platform?: string;
  exePath?: string;
  stdinTTY?: boolean;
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
): Promise<{ exitCode: number; output: UpdateCheckOutput | UpdateDoneOutput | UpdateErrorOutput }> {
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

  if ((deps.compiled ?? isCompiled()) !== true && deps.exePath === undefined) {
    return {
      exitCode: UPDATE_EXIT.NOT_COMPILED,
      output: {
        mode: "error",
        message: "koichi update needs a compiled binary; a source checkout updates with git",
      },
    };
  }

  const current = deps.currentVersion ?? KOICHI_VERSION;
  const configUrl =
    deps.configManifestUrl !== undefined ? deps.configManifestUrl : (deps.loadConfigManifestUrl ?? defaultLoadConfigManifestUrl)(stateDir);
  if (configUrl !== undefined && configUrl.trim().length === 0) throw new Error("update.manifestUrl must be a non-empty string");
  for (const url of [flagUrl, configUrl]) {
    if (url === undefined) continue;
    try {
      assertHttpsOrLoopback(url);
    } catch (e) {
      return {
        exitCode: UPDATE_EXIT.FAILED,
        output: { mode: "error", message: e instanceof Error ? e.message : String(e) },
      };
    }
  }
  const fetchToken = deps.getToken ?? (() => resolveGithubToken({
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.runGhAuthToken !== undefined ? { runGhAuthToken: deps.runGhAuthToken } : {}),
  }));
  let tokenPromise: Promise<string | undefined> | undefined;
  const getToken = (): Promise<string | undefined> => (tokenPromise ??= fetchToken());
  const resolved = await resolveManifest({
    ...(flagUrl !== undefined ? { flagUrl } : {}),
    ...(configUrl !== undefined ? { configUrl } : {}),
    ...(deps.fetchJson !== undefined ? { fetchJson: deps.fetchJson } : {}),
    getToken,
  });
  const cmp = compareSemver(resolved.manifest.version, current);
  const out = deps.stdout ?? ((s: string) => process.stdout.write(s));

  if (cmp <= 0) {
    out(`koichi is up to date (current v${current}, latest v${resolved.manifest.version})\n`);
    return {
      exitCode: UPDATE_EXIT.SUCCESS,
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
  const apiUrl = resolved.apiDownloadUrls[asset.file];
  const viaApi = resolved.authenticated && apiUrl !== undefined && isGithubUrl(apiUrl);
  const downloadUrl = viaApi ? apiUrl : new URL(asset.file, resolved.assetBaseUrl).href;
  try {
    assertHttpsOrLoopback(downloadUrl);
  } catch (e) {
    return {
      exitCode: UPDATE_EXIT.FAILED,
      output: { mode: "error", message: e instanceof Error ? e.message : String(e) },
    };
  }

  const tty = deps.stdinTTY ?? process.stdin.isTTY ?? false;
  if (check || (!yes && !tty)) {
    out(`update available: v${current} -> v${resolved.manifest.version} (${asset.file}, ${asset.size} bytes)\n`);
    if (!check) out("pass --yes to confirm non-interactively\n");
    return {
      exitCode: UPDATE_EXIT.AVAILABLE,
      output: {
        mode: "check",
        current,
        latest: resolved.manifest.version,
        upToDate: false,
        source: resolved.source,
        manifestUrl: resolved.manifestUrl,
        asset: { platform: asset.platform, file: asset.file, size: asset.size },
        downloadUrl,
        ...(!check ? { note: "non-interactive session: ran the check only; pass --yes to update" } : {}),
      },
    };
  }

  const confirm = deps.confirm ?? stdinConfirm;
  if (!yes) {
    const ok = await confirm(
      `Download v${resolved.manifest.version} (${asset.file}, ${asset.size} bytes) and replace the current binary? [y/N] `,
    );
    if (!ok) throw new Error("update cancelled (pass --yes to confirm non-interactively)");
  }

  const exePath = deps.exePath ?? process.execPath;
  const destPath = updateTempPath(exePath);
  out(`downloading v${resolved.manifest.version} (${asset.size} bytes)...\n`);
  await downloadAsset({
    url: downloadUrl,
    expectedSize: asset.size,
    sha256: asset.sha256,
    destPath,
    ...(viaApi ? { headers: await apiDownloadHeaders(getToken) } : {}),
    ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
  });
  out("download verified; installing...\n");
  const swapped = await swapExecutable({ exePath, downloadedPath: destPath });

  const settle = deps.settleDaemon ?? ((dir: string) => settleDaemonForUpdate(dir));
  const daemon = await settle(stateDir);
  out(`updated to v${resolved.manifest.version}; ${daemon.message}\n`);
  return {
    exitCode: UPDATE_EXIT.SUCCESS,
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

async function apiDownloadHeaders(getToken: () => Promise<string | undefined>): Promise<Record<string, string>> {
  const token = await getToken();
  return { Accept: "application/octet-stream", ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}) };
}

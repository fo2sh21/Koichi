export interface UpdateManifestAsset {
  platform: string;
  file: string;
  size: number;
  sha256: string;
}

export interface UpdateManifest {
  version: string;
  builtAt: string;
  assets: UpdateManifestAsset[];
}

export interface ManifestResolution {
  manifest: UpdateManifest;
  source: "flag" | "config" | "github";
  manifestUrl: string;
  assetBaseUrl: string;
}

export const GITHUB_OWNER = "fo2sh21";
export const GITHUB_REPO = "local-model-agent-harness";
export const GITHUB_RELEASES_URL = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
export const GITHUB_MANIFEST_ASSET = "manifest.json";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

function parseSemverParts(version: string): { nums: [number, number, number]; pre: string | null } {
  const m = SEMVER.exec(version);
  if (!m) throw new Error(`invalid semver version: ${JSON.stringify(version)}`);
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null };
}

export function compareSemver(left: string, right: string): -1 | 0 | 1 {
  const a = parseSemverParts(left);
  const b = parseSemverParts(right);
  for (let i = 0 as number; i < 3; i++) {
    const x = a.nums[i as 0 | 1 | 2]!;
    const y = b.nums[i as 0 | 1 | 2]!;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (a.pre === b.pre) return 0;
  if (a.pre === null) return 1;
  if (b.pre === null) return -1;
  return a.pre < b.pre ? -1 : 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAsset(input: unknown): UpdateManifestAsset {
  if (!isRecord(input)) throw new Error("release manifest: assets must be objects");
  const { platform, file, size, sha256 } = input;
  if (typeof platform !== "string" || platform.length === 0) throw new Error("release manifest: asset platform must be a non-empty string");
  if (typeof file !== "string" || file.length === 0) throw new Error("release manifest: asset file must be a non-empty string");
  if (file.includes("/") || file.includes("\\") || file.split(".").includes("..")) {
    throw new Error(`release manifest: asset file must be a plain file name: ${JSON.stringify(file)}`);
  }
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) {
    throw new Error("release manifest: asset size must be a positive integer");
  }
  if (typeof sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(sha256)) {
    throw new Error("release manifest: asset sha256 must be 64 hex characters");
  }
  return { platform, file, size, sha256: sha256.toLowerCase() };
}

export function parseManifest(input: unknown): UpdateManifest {
  if (!isRecord(input)) throw new Error("release manifest: must be a JSON object");
  const { version, builtAt, assets } = input;
  if (typeof version !== "string" || version.length === 0) throw new Error("release manifest: version must be a non-empty string");
  parseSemverParts(version);
  if (typeof builtAt !== "string" || builtAt.length === 0) throw new Error("release manifest: builtAt must be a non-empty string");
  if (!Array.isArray(assets) || assets.length === 0) throw new Error("release manifest: assets must be a non-empty array");
  return { version, builtAt, assets: assets.map(parseAsset) };
}

export function currentPlatform(): string {
  if (process.platform === "win32" && process.arch === "x64") return "win-x64";
  throw new Error(`update is not supported on this platform: ${process.platform}-${process.arch}`);
}

export function pickAsset(manifest: UpdateManifest, platform: string): UpdateManifestAsset {
  const found = manifest.assets.find((a) => a.platform === platform);
  if (!found) {
    const have = manifest.assets.map((a) => a.platform).join(", ");
    throw new Error(`release ${manifest.version} has no asset for platform ${platform} (has: ${have})`);
  }
  return found;
}

export type FetchJson = (url: string) => Promise<unknown>;

export function defaultFetchJson(timeoutMs = 30000): FetchJson {
  return async (url: string): Promise<unknown> => {
    const headers: Record<string, string> = { "User-Agent": "koichi-update" };
    if (url.startsWith("https://api.github.com/")) headers["Accept"] = "application/vnd.github+json";
    let res: Response;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new Error(`failed to fetch ${url}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!res.ok) throw new Error(`failed to fetch ${url}: HTTP ${res.status}`);
    try {
      return (await res.json()) as unknown;
    } catch {
      throw new Error(`failed to parse JSON from ${url}`);
    }
  };
}

interface GithubRelease {
  assets: { name: string; browser_download_url: string }[];
}

function parseGithubRelease(input: unknown): GithubRelease {
  if (!isRecord(input) || !Array.isArray(input.assets)) throw new Error("github release metadata has no assets array");
  const assets: GithubRelease["assets"] = [];
  for (const entry of input.assets) {
    if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.browser_download_url !== "string") continue;
    assets.push({ name: entry.name, browser_download_url: entry.browser_download_url });
  }
  return { assets };
}

function baseOf(url: string): string {
  const u = new URL(url);
  const idx = u.pathname.lastIndexOf("/");
  u.pathname = idx <= 0 ? "/" : u.pathname.slice(0, idx + 1);
  u.search = "";
  u.hash = "";
  return u.href;
}

export async function resolveManifest(opts: {
  flagUrl?: string;
  configUrl?: string;
  fetchJson?: FetchJson;
}): Promise<ManifestResolution> {
  const fetchJson = opts.fetchJson ?? defaultFetchJson();
  if (opts.flagUrl !== undefined) {
    const manifest = parseManifest(await fetchJson(opts.flagUrl));
    return { manifest, source: "flag", manifestUrl: opts.flagUrl, assetBaseUrl: baseOf(opts.flagUrl) };
  }
  if (opts.configUrl !== undefined) {
    const manifest = parseManifest(await fetchJson(opts.configUrl));
    return { manifest, source: "config", manifestUrl: opts.configUrl, assetBaseUrl: baseOf(opts.configUrl) };
  }
  const release = parseGithubRelease(await fetchJson(GITHUB_RELEASES_URL));
  const found = release.assets.find((a) => a.name === GITHUB_MANIFEST_ASSET);
  if (!found) {
    throw new Error(
      `latest github release has no ${GITHUB_MANIFEST_ASSET} asset; pass --manifest-url or set update.manifestUrl`,
    );
  }
  const manifest = parseManifest(await fetchJson(found.browser_download_url));
  return { manifest, source: "github", manifestUrl: found.browser_download_url, assetBaseUrl: baseOf(found.browser_download_url) };
}

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { win32 } from "node:path";
import { resolveExecutable } from "../../tools/run_cmd/resolve-exe.ts";
import { MAX_LOGIN_URL_BYTES, isLoopbackHostname } from "./urls.ts";

export { MAX_LOGIN_URL_BYTES as MAX_BROWSER_URL_BYTES };

export type BrowserSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => Pick<ChildProcess, "unref"> & Partial<Pick<ChildProcess, "once" | "removeListener">>;

export interface OpenBrowserOptions {
  spawn?: BrowserSpawnFn;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  projectRoot?: string;
}

export function validateBrowserUrl(url: URL): string {
  if (!(url instanceof URL)) {
    throw new Error("login address is not a valid address");
  }
  let parsed: URL;
  try {
    parsed = new URL(url.href);
  } catch {
    throw new Error("login address is not a valid address");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))) {
    throw new Error("login address must use https, or http on a local loopback address");
  }
  if (parsed.username || parsed.password) {
    throw new Error("login address must not contain a user name or password");
  }
  const safeHref = parsed.href;
  if (Buffer.byteLength(safeHref, "utf8") > MAX_LOGIN_URL_BYTES) {
    throw new Error("login address is too long to open");
  }
  return safeHref;
}

function browserCommand(
  safeUrl: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  projectRoot: string,
): { command: string; args: string[] } {
  if (platform === "win32") {
    const systemRoot = env["SystemRoot"] || env["WINDIR"] || "C:\\Windows";
    const rundll = win32.join(systemRoot, "System32", "rundll32.exe");
    return { command: rundll, args: ["url.dll,FileProtocolHandler", safeUrl] };
  }
  if (platform === "darwin") {
    return { command: "/usr/bin/open", args: [safeUrl] };
  }
  const resolved = resolveExecutable("xdg-open", { env, projectRoot });
  if (resolved.kind !== "file") {
    throw new Error("could not find a browser launcher on this computer");
  }
  return { command: resolved.path, args: [safeUrl] };
}

export async function openInBrowser(url: URL, opts: OpenBrowserOptions = {}): Promise<void> {
  const safeUrl = validateBrowserUrl(url);
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const projectRoot = opts.projectRoot ?? process.cwd();
  const { command, args } = browserCommand(safeUrl, platform, env, projectRoot);
  const spawnFn: BrowserSpawnFn = opts.spawn ?? nodeSpawn;
  const options: SpawnOptions = {
    shell: false,
    windowsHide: true,
    detached: true,
    stdio: "ignore",
  };
  await new Promise<void>((resolve, reject) => {
    let child: ReturnType<BrowserSpawnFn>;
    try {
      child = spawnFn(command, args, options);
    } catch {
      reject(new Error("could not open your web browser"));
      return;
    }
    child.unref?.();
    if (typeof child.once !== "function") {
      resolve();
      return;
    }
    let settled = false;
    const onError = () => {
      if (settled) return;
      settled = true;
      child.removeListener?.("spawn", onSpawn);
      reject(new Error("could not open your web browser"));
    };
    const onSpawn = () => {
      if (settled) return;
      settled = true;
      child.removeListener?.("error", onError);
      resolve();
    };
    child.once("error", onError);
    child.once("spawn", onSpawn);
  });
}

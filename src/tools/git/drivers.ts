import { spawn } from "node:child_process";
import { DRIVER_SETTING_RE, hardenGitArgs } from "./hardened.ts";

const DISCOVERY_TIMEOUT_MS = 10_000;
const DRIVER_KEY_PATTERN = "^(filter|diff|merge)\\.";

async function runConfigProbe(
  gitBin: string,
  cwd: string,
  env: Record<string, string>,
  emptyHooksDir: string,
): Promise<string> {
  const probeArgs = hardenGitArgs(
    ["config", "--null", "--name-only", "--get-regexp", DRIVER_KEY_PATTERN],
    emptyHooksDir,
    [],
  );
  return new Promise<string>((resolve, reject) => {
    const child = spawn(gitBin, probeArgs, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => {
        child.kill();
        reject(new Error("git driver discovery timed out"));
      });
    }, DISCOVERY_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      out.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err.push(chunk);
    });
    child.on("error", (e) => {
      finish(() => reject(e));
    });
    child.on("close", (code) => {
      finish(() => {
        if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
        else if (code === 1) resolve("");
        else
          reject(
            new Error(
              `git driver discovery failed with exit code ${code}: ${Buffer.concat(err).toString("utf8").slice(0, 500)}`,
            ),
          );
      });
    });
  });
}

export async function gitDriverOverrides(
  gitBin: string,
  cwd: string,
  env: Record<string, string>,
  emptyHooksDir: string,
): Promise<string[]> {
  const probed = await runConfigProbe(gitBin, cwd, env, emptyHooksDir);
  const seen = new Set<string>();
  const overrides: string[] = [];
  for (const key of probed.split("\0")) {
    if (key.length === 0) continue;
    if (!DRIVER_SETTING_RE.test(key)) continue;
    if (/[=\0\r\n]/.test(key)) {
      throw new Error(`refusing to run git with un-neutralizable driver key: ${key}`);
    }
    if (seen.has(key)) continue;
    seen.add(key);
    overrides.push(`${key}=`);
  }
  const names = new Set<string>();
  for (const key of seen) {
    const first = key.indexOf(".");
    const last = key.lastIndexOf(".");
    if (key.slice(0, first).toLowerCase() !== "filter") continue;
    const name = key.slice(first + 1, last);
    if (name.length === 0 || names.has(name)) continue;
    names.add(name);
    overrides.push(`filter.${name}.required=false`);
  }
  return overrides;
}

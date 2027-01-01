import { homedir } from "node:os";
import { localKeyDir } from "../../core/state-dir.ts";
import { safeCanonicalAbs } from "../path-policy.ts";

function normalize(text: string, lower: boolean): string {
  const out = text
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/['"`^]/g, "");
  return lower ? out.toLowerCase() : out;
}

function trimTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function addFolderVariants(base: string, lower: boolean, out: Set<string>): void {
  out.add(base);
  const drive = /^([a-z]):\/(.*)$/.exec(base);
  if (drive) out.add(`/${drive[1]}/${drive[2]}`);
  const home = trimTrailingSlash(normalize(homedir(), lower));
  if (home.length > 1 && base.startsWith(`${home}/`)) {
    const rel = base.slice(home.length + 1);
    for (const form of [
      `~/${rel}`,
      `$HOME/${rel}`,
      `\${HOME}/${rel}`,
      `%USERPROFILE%/${rel}`,
      `$env:USERPROFILE/${rel}`,
      `\${env:USERPROFILE}/${rel}`,
      `$env:HOME/${rel}`,
      `\${env:HOME}/${rel}`,
      `$USERPROFILE/${rel}`,
      `\${USERPROFILE}/${rel}`,
    ]) {
      out.add(normalize(form, lower));
    }
  }
}

function keyFolderPatterns(lower: boolean): string[] {
  const dir = localKeyDir();
  const real = safeCanonicalAbs(dir);
  const out = new Set<string>();
  for (const folder of real === dir ? [dir] : [dir, real]) {
    addFolderVariants(trimTrailingSlash(normalize(folder, lower)), lower, out);
  }
  return [...out];
}

const NAME_CHAR = /[A-Za-z0-9._-]/;

export function scriptNamesKeyFolder(script: string): boolean {
  const lower = process.platform === "win32";
  const text = normalize(script, lower);
  for (const folder of keyFolderPatterns(lower)) {
    if (folder.length === 0) continue;
    let from = 0;
    for (;;) {
      const at = text.indexOf(folder, from);
      if (at < 0) break;
      const after = text[at + folder.length];
      if (after === undefined || !NAME_CHAR.test(after)) return true;
      from = at + 1;
    }
  }
  return false;
}

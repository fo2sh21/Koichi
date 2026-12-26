import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { containedIn } from "../tools/contracts.ts";
import { OutsideItemError } from "./item.ts";

const MAX_FOLDER_FILES = 2_000;
const MAX_FOLDER_BYTES = 64 * 1024 * 1024;

export function hashFile(path: string): string {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(1 << 16);
  const fd = openSync(path, "r");
  try {
    for (let n = readSync(fd, chunk); n > 0; n = readSync(fd, chunk)) hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

const slashed = (path: string): string => path.replaceAll("\\", "/");

export interface NamedPath {
  abs: string;
  /** Relative to the project when inside it, so that a second clone of the same content has the same hash. */
  label: string;
  state: "file" | "folder" | "missing";
}

/** The file or folder an argument names, or null when the argument is not a path. */
export function namedPath(text: string, projectRoot: string | undefined): NamedPath | null {
  if (text.length === 0 || /[\0\r\n]/.test(text)) return null;
  const explicit = /^\.{1,2}(?:[\\/]|$)/.test(text);
  const absolute = isAbsolute(text);
  if (!explicit && !absolute && (!projectRoot || !/[\\/.]/.test(text))) return null;
  if (explicit && !projectRoot) throw new OutsideItemError(`${text} needs a full path, because your own items do not start in a project`);
  const abs = absolute ? resolve(text) : resolve(projectRoot!, text);
  if (!absolute && !containedIn(resolve(projectRoot!), abs)) {
    if (explicit) throw new OutsideItemError(`${text} leads out of the project`);
    return null;
  }
  const inProject = projectRoot !== undefined && containedIn(resolve(projectRoot), abs);
  const label = inProject ? slashed(relative(resolve(projectRoot), abs)) || "." : slashed(abs);
  let stat;
  try {
    stat = statSync(abs);
  } catch {
    return explicit || absolute ? { abs, label, state: "missing" } : null;
  }
  if (!explicit && !absolute && !stat.isFile()) return null;
  if (inProject && !containedIn(realpathSync(projectRoot), realpathSync(abs))) throw new OutsideItemError(`${text} is a link that leads out of the project`);
  if (stat.isFile()) return { abs, label, state: "file" };
  if (stat.isDirectory()) return { abs, label, state: "folder" };
  throw new OutsideItemError(`${text} is not a normal file or folder`);
}

/** Every file below `root`, by relative path. A link is kept as the place it points to, which must be inside. */
export function hashFolder(root: string): Record<string, string> {
  const base = realpathSync(root);
  const out: Record<string, string> = {};
  let files = 0;
  let bytes = 0;
  const visit = (folder: string): void => {
    for (const name of readdirSync(folder).sort()) {
      const abs = join(folder, name);
      const label = slashed(relative(base, abs));
      const real = realpathSync(abs);
      if (!containedIn(base, real)) throw new OutsideItemError(`${label} is a link that leads out of the folder`);
      if (++files > MAX_FOLDER_FILES) throw new OutsideItemError(`the folder has more than ${MAX_FOLDER_FILES} files`);
      const stat = lstatSync(abs);
      if (stat.isSymbolicLink()) out[label] = `link:${slashed(relative(base, real))}`;
      else if (stat.isDirectory()) visit(abs);
      else if (stat.isFile()) {
        bytes += stat.size;
        if (bytes > MAX_FOLDER_BYTES) throw new OutsideItemError("the folder is larger than 64 MB");
        out[label] = hashFile(abs);
      } else throw new OutsideItemError(`${label} is not a normal file`);
    }
  };
  visit(base);
  return out;
}

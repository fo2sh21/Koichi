import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { containedIn } from "../tools/contracts.ts";
import { sanitizePathInput } from "../tools/paths.ts";
import { OutsideItemError } from "./item.ts";

const MAX_FOLDER_FILES = 2_000;
const MAX_FOLDER_BYTES = 64 * 1024 * 1024;
export const MAX_PROJECT_FILE_BYTES = MAX_FOLDER_BYTES;

export function hashFile(path: string, maxBytes?: number, label?: string): string {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(1 << 16);
  const fd = openSync(path, "r");
  try {
    if (maxBytes !== undefined && fstatSync(fd).size > maxBytes) {
      throw new OutsideItemError(`${label ?? path} is larger than ${Math.round(maxBytes / (1024 * 1024))} MB`);
    }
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

export function isFileUrl(text: string): boolean {
  return /^file:/i.test(text);
}

export function fileUrlPath(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new OutsideItemError(`${text} is not a valid file address`);
  }
  if (url.protocol !== "file:" || url.host !== "" || url.hostname !== "" || /^file:\/\/[^/]/i.test(text)) {
    throw new OutsideItemError(`${text} names another host and cannot be checked`);
  }
  try {
    return fileURLToPath(url);
  } catch {
    throw new OutsideItemError(`${text} is not a valid file address`);
  }
}

function realNative(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

// Expands 8.3 short names without following links, so a short path to a link inside the project is still caught.
function expandBeforeLink(abs: string): string {
  const { root } = parse(abs);
  const segs = abs.slice(root.length).split(/[\\/]/).filter((s) => s.length > 0);
  let cur = root;
  let lastValid = root;
  for (let i = 0; i < segs.length; i++) {
    const next = join(cur, segs[i]!);
    let lst;
    try {
      lst = lstatSync(next);
    } catch {
      return join(realNative(lastValid) ?? lastValid, ...segs.slice(i));
    }
    if (lst.isSymbolicLink()) return join(realNative(lastValid) ?? lastValid, ...segs.slice(i));
    cur = next;
    lastValid = next;
  }
  return realNative(abs) ?? abs;
}

function rejectUnsafeSpelling(text: string, target: string, projectRoot: string | undefined, definitePath: boolean): boolean {
  const checked = sanitizePathInput(target);
  if (checked.ok) return false;
  if (definitePath || /device name/i.test(checked.reason) || /::/.test(target)) {
    throw new OutsideItemError(`${text}: ${checked.reason}`);
  }
  if (projectRoot && (/alternate data streams/i.test(checked.reason) || /trailing dot or space/i.test(checked.reason))) {
    const base = /alternate data streams/i.test(checked.reason) ? target.split(":")[0]! : target.replace(/[ .]+$/, "");
    if (base.length > 0 && existsSync(resolve(projectRoot, base))) {
      throw new OutsideItemError(`${text}: ${checked.reason}`);
    }
  }
  return true;
}

/** The file or folder an argument names, or null when the argument is not a path. */
export function namedPath(text: string, projectRoot: string | undefined): NamedPath | null {
  if (text.length === 0 || /[\0\r\n]/.test(text)) return null;
  if (/^(?!file:)[A-Za-z][A-Za-z0-9+.-]+:\/\//i.test(text)) return null;
  const fromUrl = isFileUrl(text);
  const target = fromUrl ? fileUrlPath(text) : text;
  const explicit = /^\.{1,2}(?:[\\/]|$)/.test(target);
  const hasParent = /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(target);
  const trailingSlash = /[\\/]$/.test(target);
  const absolute = isAbsolute(target);
  if (!explicit && !absolute && (!projectRoot || !/[\\/.]/.test(target))) return null;
  if (rejectUnsafeSpelling(text, target, projectRoot, fromUrl || explicit || absolute || hasParent || trailingSlash)) return null;
  if (explicit && !projectRoot) throw new OutsideItemError(`${text} needs a full path, because your own items do not start in a project`);
  const rootLex = projectRoot !== undefined ? resolve(projectRoot) : undefined;
  const rootReal = projectRoot !== undefined ? realNative(projectRoot) ?? rootLex : undefined;
  const abs = absolute ? resolve(target) : resolve(rootLex!, target);
  if (!absolute && rootLex !== undefined && !containedIn(rootLex, abs)) {
    if (explicit || hasParent) throw new OutsideItemError(`${text} leads out of the project`);
    return null;
  }
  const expanded = rootReal !== undefined && !containedIn(rootLex!, abs) && !containedIn(rootReal, abs) ? expandBeforeLink(abs) : abs;
  const inLexOrExpanded = rootLex !== undefined && rootReal !== undefined && (containedIn(rootLex, abs) || containedIn(rootReal, abs) || containedIn(rootReal, expanded));
  const labelFor = (real: string | null): string => {
    if (rootReal === undefined) return slashed(real ?? abs);
    if (real !== null && containedIn(rootReal, real)) return slashed(relative(rootReal, real)) || ".";
    if (containedIn(rootLex!, abs)) return slashed(relative(rootLex!, abs)) || ".";
    if (containedIn(rootReal, expanded)) return slashed(relative(rootReal, expanded)) || ".";
    return slashed(real ?? abs);
  };
  let stat;
  try {
    stat = statSync(abs);
  } catch {
    return explicit || absolute ? { abs, label: labelFor(null), state: "missing" } : null;
  }
  if (!explicit && !absolute && !trailingSlash && !stat.isFile()) return null;
  const absReal = realNative(abs);
  if (inLexOrExpanded && rootReal !== undefined && (!absReal || !containedIn(rootReal, absReal))) {
    throw new OutsideItemError(`${text} is a link that leads out of the project`);
  }
  const label = labelFor(absReal);
  if (stat.isFile()) return { abs, label, state: "file" };
  if (stat.isDirectory()) return { abs, label, state: "folder" };
  throw new OutsideItemError(`${text} is not a normal file or folder`);
}

/** Every file below `root`, by relative path. A link is kept as the place it points to, which must be inside. */
export function hashFolder(root: string, digestFile?: (file: string) => string): Record<string, string> {
  const base = realpathSync.native(root);
  const out: Record<string, string> = Object.create(null);
  let files = 0;
  let bytes = 0;
  const visit = (folder: string): void => {
    for (const name of readdirSync(folder).sort()) {
      const abs = join(folder, name);
      const label = slashed(relative(base, abs));
      let real: string;
      try {
        real = realpathSync.native(abs);
      } catch {
        throw new OutsideItemError(`${label} is a broken link or cannot be read`);
      }
      if (!containedIn(base, real)) throw new OutsideItemError(`${label} is a link that leads out of the folder`);
      if (++files > MAX_FOLDER_FILES) throw new OutsideItemError(`the folder has more than ${MAX_FOLDER_FILES} files`);
      const stat = lstatSync(abs);
      if (stat.isSymbolicLink()) out[label] = `link:${slashed(relative(base, real))}`;
      else if (stat.isDirectory()) visit(abs);
      else if (stat.isFile()) {
        bytes += stat.size;
        if (bytes > MAX_FOLDER_BYTES) throw new OutsideItemError("the folder is larger than 64 MB");
        out[label] = digestFile ? digestFile(abs) : hashFile(abs);
      } else throw new OutsideItemError(`${label} is not a normal file`);
    }
  };
  visit(base);
  return out;
}

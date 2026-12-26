import { closeSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { containedIn } from "../tools/contracts.ts";

const MAX_SKILL_FILES = 200;
const MAX_SKILL_BYTES = 5 * 1024 * 1024;

export interface WalkEntry {
  label: string;
  abs: string;
  mode: number;
  symlinkToFolder: boolean;
}

export class SkillLoadError extends Error {}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function startsWithShebang(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(2);
    const count = readSync(fd, head, 0, 2, 0);
    return count === 2 && head[0] === 0x23 && head[1] === 0x21;
  } finally {
    closeSync(fd);
  }
}

function allowedName(name: string): { allowed: boolean; text: boolean } {
  const base = basename(name);
  const lower = base.toLowerCase();
  if (lower === "license" || lower === "notice") return { allowed: true, text: true };
  const ext = base.slice(base.lastIndexOf("."));
  if (ext === ".md" || ext === ".txt") return { allowed: true, text: true };
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".gif" || ext === ".webp") {
    return { allowed: true, text: false };
  }
  return { allowed: false, text: false };
}

export function walkSkillFolder(base: string): { entries: WalkEntry[]; files: number; bytes: number; textOnly: boolean } {
  const files: WalkEntry[] = [];
  let fileCount = 0;
  let totalBytes = 0;
  let textOnly = true;
  const visit = (folder: string, prefix: string): void => {
    let names: string[];
    try {
      names = readdirSync(folder).sort(compareText);
    } catch {
      throw new SkillLoadError("skill folder could not be read");
    }
    for (const name of names) {
      const abs = join(folder, name);
      const label = prefix === "" ? name : `${prefix}/${name}`;
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        throw new SkillLoadError(`"${label}" could not be read`);
      }
      let real: string;
      try {
        real = realpathSync(abs);
      } catch {
        throw new SkillLoadError(`"${label}" could not be read`);
      }
      if (!containedIn(base, real)) {
        throw new SkillLoadError(`"${label}" is a link that leads out of the skill folder`);
      }
      if (stat.isSymbolicLink()) {
        fileCount += 1;
        if (fileCount > MAX_SKILL_FILES) throw new SkillLoadError("skill has more than 200 files");
        let target;
        try {
          target = statSync(abs);
        } catch {
          throw new SkillLoadError(`"${label}" could not be read`);
        }
        if (target.isDirectory()) {
          files.push({ label, abs, mode: 0, symlinkToFolder: true });
        } else if (target.isFile()) {
          files.push({ label, abs, mode: target.mode, symlinkToFolder: false });
        } else {
          throw new SkillLoadError(`"${label}" is not a normal file`);
        }
        continue;
      }
      if (stat.isDirectory()) {
        visit(abs, label);
        continue;
      }
      if (!stat.isFile()) throw new SkillLoadError(`"${label}" is not a normal file`);
      fileCount += 1;
      if (fileCount > MAX_SKILL_FILES) throw new SkillLoadError("skill has more than 200 files");
      totalBytes += stat.size;
      if (totalBytes > MAX_SKILL_BYTES) throw new SkillLoadError("skill is larger than 5 MB");
      files.push({ label, abs, mode: stat.mode, symlinkToFolder: false });
    }
  };
  visit(base, "");
  if (!files.some((entry) => entry.label === "SKILL.md")) {
    throw new SkillLoadError("SKILL.md is missing");
  }
  for (const entry of files) {
    const kind = allowedName(entry.label);
    if (!kind.allowed) {
      textOnly = false;
      continue;
    }
    if (!kind.text) continue;
    if (entry.symlinkToFolder) {
      textOnly = false;
      continue;
    }
    if (process.platform !== "win32" && (entry.mode & 0o111) !== 0) textOnly = false;
    if (entry.label !== "SKILL.md") {
      try {
        if (startsWithShebang(entry.abs)) textOnly = false;
      } catch {
        throw new SkillLoadError(`"${entry.label}" could not be read`);
      }
    }
  }
  return { entries: files, files: fileCount, bytes: totalBytes, textOnly };
}

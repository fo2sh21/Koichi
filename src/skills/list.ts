import { escapeUntrustedMarkers } from "../context/markers.ts";
import { estimateTokens } from "../context/measure.ts";
import { scrubStringWithFlag } from "../core/scrub.ts";
import type { Skill } from "./types.ts";

const DESCRIPTION_LIMIT = 200;
const CUT_MARK = "…(cut)";
const WINDOW_BUDGET_DIVISOR = 100;

export type SkillOpenCounts = ReadonlyMap<string, number> | Readonly<Record<string, number>>;
export type SkillPinned =
  | ReadonlySet<string>
  | readonly string[]
  | ReadonlyMap<string, unknown>
  | Readonly<Record<string, unknown>>;

export interface SkillListInput {
  skills: readonly Skill[];
  windowTokens: number;
  opens?: SkillOpenCounts;
  pinned?: SkillPinned;
  own?: ReadonlySet<string>;
}

interface Entry {
  skill: Skill;
  pinned: boolean;
  own: boolean;
  opens: number;
  full: string;
  bare: string;
  withDescription: boolean;
  kept: boolean;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function escapeSkillText(text: string): string {
  return escapeUntrustedMarkers(text);
}

function displayName(skill: Skill): string {
  const raw = typeof skill.name === "string" ? skill.name : String(skill.name ?? "");
  return escapeSkillText(scrubStringWithFlag(oneLine(raw)).out);
}

function displayDescription(skill: Skill): string {
  const raw = typeof skill.description === "string" ? skill.description : String(skill.description ?? "");
  const flat = oneLine(scrubStringWithFlag(raw).out);
  const chars = Array.from(flat);
  const cut = chars.length > DESCRIPTION_LIMIT ? chars.slice(0, DESCRIPTION_LIMIT).join("") + CUT_MARK : flat;
  return escapeSkillText(cut);
}

function readOpens(opens?: SkillOpenCounts): Map<string, number> {
  const out = new Map<string, number>();
  if (!opens) return out;
  const mapLike = opens as ReadonlyMap<string, number>;
  if (typeof mapLike.get === "function" && typeof mapLike.entries === "function") {
    for (const [name, count] of mapLike.entries()) {
      if (typeof name !== "string") continue;
      out.set(name, typeof count === "number" && Number.isFinite(count) ? Math.max(0, count) : 0);
    }
    return out;
  }
  for (const [name, count] of Object.entries(opens as Readonly<Record<string, number>>)) {
    out.set(name, typeof count === "number" && Number.isFinite(count) ? Math.max(0, count) : 0);
  }
  return out;
}

function readPinned(pinned?: SkillPinned): Set<string> {
  const out = new Set<string>();
  if (!pinned) return out;
  const mapLike = pinned as ReadonlyMap<string, unknown>;
  if (typeof mapLike.get === "function" && typeof mapLike.entries === "function") {
    for (const name of mapLike.keys()) if (typeof name === "string") out.add(name);
    return out;
  }
  if (typeof pinned !== "string" && typeof (pinned as Iterable<string>)[Symbol.iterator] === "function") {
    for (const name of pinned as Iterable<string>) if (typeof name === "string") out.add(name);
    return out;
  }
  if (typeof pinned === "object") {
    for (const [name, on] of Object.entries(pinned as Readonly<Record<string, unknown>>)) if (on) out.add(name);
  }
  return out;
}

function moreLine(count: number): string {
  const noun = count === 1 ? "skill" : "skills";
  return `${count} more ${noun} can be found by searching with the \`skill\` tool.`;
}

export function skillListText(input: SkillListInput): string {
  const { skills, windowTokens } = input;
  if (!Array.isArray(skills) || skills.length === 0) return "";
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return "";
  const budget = Math.floor(windowTokens / WINDOW_BUDGET_DIVISOR);
  if (budget <= 0) return "";

  const opens = readOpens(input.opens);
  const pinned = readPinned(input.pinned);
  const own = input.own;
  const entries: Entry[] = skills.map((skill) => {
    const name = displayName(skill);
    const description = displayDescription(skill);
    const bare = `- ${name}`;
    const full = description.length > 0 ? `${bare}: ${description}` : bare;
    return {
      skill,
      pinned: pinned.has(skill.name),
      own: own?.has(skill.name) === true,
      opens: opens.get(skill.name) ?? 0,
      full,
      bare,
      withDescription: description.length > 0,
      kept: true,
    };
  });

  entries.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.own !== b.own) return a.own ? -1 : 1;
    if (a.opens !== b.opens) return b.opens - a.opens;
    return (
      compareText(a.skill.name, b.skill.name) ||
      compareText(a.skill.layer, b.skill.layer) ||
      compareText(a.skill.hash, b.skill.hash) ||
      compareText(a.full, b.full)
    );
  });

  const lines: string[] = [];
  const render = (): string => {
    lines.length = 0;
    lines.push("<untrusted-skills>");
    let missing = 0;
    for (const entry of entries) {
      if (!entry.kept) {
        missing++;
        continue;
      }
      lines.push(entry.withDescription ? entry.full : entry.bare);
    }
    if (missing > 0) lines.push(moreLine(missing));
    lines.push("</untrusted-skills>");
    return lines.join("\n");
  };

  const byteLen = (text: string): number => Buffer.byteLength(text, "utf8");
  const openBytes = byteLen("<untrusted-skills>");
  const closeBytes = byteLen("</untrusted-skills>");
  const wrapperBytes = openBytes + closeBytes;
  const capBytes = budget * 3;
  const fullBytes = entries.map((e) => byteLen(e.full));
  const bareBytes = entries.map((e) => byteLen(e.bare));
  let totalFull = 0;
  let totalBare = 0;
  for (let i = 0; i < entries.length; i++) {
    totalFull += fullBytes[i]!;
    totalBare += bareBytes[i]!;
  }
  const n = entries.length;
  if (wrapperBytes + totalFull + n + 1 <= capBytes) return render();

  const noMissingBytes = (lineBytes: number): number => wrapperBytes + lineBytes + n + 1;
  if (entries.some((e) => e.own && e.withDescription)) {
    const dropIndices: number[] = [];
    for (let i = n - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.withDescription && !entry.own) dropIndices.push(i);
    }
    const dropDelta = new Array<number>(dropIndices.length + 1).fill(0);
    for (let k = 0; k < dropIndices.length; k++) {
      const idx = dropIndices[k]!;
      dropDelta[k + 1] = dropDelta[k]! + (fullBytes[idx]! - bareBytes[idx]!);
    }
    if (noMissingBytes(totalFull - dropDelta[dropIndices.length]!) <= capBytes) {
      let low = 1;
      let high = dropIndices.length;
      let best = -1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        if (noMissingBytes(totalFull - dropDelta[mid]!) <= capBytes) {
          best = mid;
          high = mid - 1;
        } else {
          low = mid + 1;
        }
      }
      if (best > 0) for (let k = 0; k < best; k++) entries[dropIndices[k]!]!.withDescription = false;
      return render();
    }
    for (const idx of dropIndices) entries[idx]!.withDescription = false;
    const lineBytes = entries.map((entry, i) => (entry.withDescription ? fullBytes[i]! : bareBytes[i]!));
    let totalLine = 0;
    for (const b of lineBytes) totalLine += b;
    const nameOrder: number[] = [];
    for (let i = n - 1; i >= 0; i--) nameOrder.push(i);
    const lineDrop = new Array<number>(n + 1).fill(0);
    for (let j = 0; j < n; j++) lineDrop[j + 1] = lineDrop[j]! + lineBytes[nameOrder[j]!]!;
    const ownWithMissingBytes = (j: number): number =>
      wrapperBytes + (totalLine - lineDrop[j]!) + byteLen(moreLine(j)) + (n - j + 2);
    let low = 1;
    let high = n;
    let bestOwn = -1;
    if (ownWithMissingBytes(n) <= capBytes) {
      while (low <= high) {
        const mid = (low + high) >> 1;
        if (ownWithMissingBytes(mid) <= capBytes) {
          bestOwn = mid;
          high = mid - 1;
        } else {
          low = mid + 1;
        }
      }
    }
    if (bestOwn >= 0) {
      for (let j = 0; j < bestOwn; j++) entries[nameOrder[j]!]!.kept = false;
      return render();
    }
    for (const entry of entries) entry.withDescription = false;
  } else {
    const descOrder: number[] = [];
    for (let i = n - 1; i >= 0; i--) if (entries[i]!.withDescription) descOrder.push(i);
    const descDelta = new Array<number>(descOrder.length + 1).fill(0);
    for (let k = 0; k < descOrder.length; k++) {
      const idx = descOrder[k]!;
      descDelta[k + 1] = descDelta[k]! + (fullBytes[idx]! - bareBytes[idx]!);
    }
    let low = 1;
    let high = descOrder.length;
    let bestDesc = -1;
    if (noMissingBytes(totalFull - descDelta[descOrder.length]!) <= capBytes) {
      while (low <= high) {
        const mid = (low + high) >> 1;
        if (noMissingBytes(totalFull - descDelta[mid]!) <= capBytes) {
          bestDesc = mid;
          high = mid - 1;
        } else {
          low = mid + 1;
        }
      }
    }
    if (bestDesc >= 0) {
      for (let k = 0; k < bestDesc; k++) entries[descOrder[k]!]!.withDescription = false;
      return render();
    }
    for (const entry of entries) entry.withDescription = false;
  }

  const nameOrder: number[] = [];
  for (let i = n - 1; i >= 0; i--) nameOrder.push(i);
  const bareDrop = new Array<number>(n + 1).fill(0);
  for (let j = 0; j < n; j++) bareDrop[j + 1] = bareDrop[j]! + bareBytes[nameOrder[j]!]!;
  const withMissingBytes = (j: number): number =>
    wrapperBytes + (totalBare - bareDrop[j]!) + byteLen(moreLine(j)) + (n - j + 2);
  let low = 1;
  let high = n;
  let bestName = -1;
  if (withMissingBytes(n) <= capBytes) {
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (withMissingBytes(mid) <= capBytes) {
        bestName = mid;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
  }
  if (bestName >= 0) {
    for (let j = 0; j < bestName; j++) entries[nameOrder[j]!]!.kept = false;
    return render();
  }

  const wrapperOnly = "<untrusted-skills>\n</untrusted-skills>";
  return wrapperBytes + 1 <= capBytes ? wrapperOnly : "";
}

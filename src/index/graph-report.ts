import { sanitizeText } from "../core/text-sanitize.ts";
import { rangeDefinitions } from "./definitions.ts";
import { dependentsOf, type GraphTarget, renderDependents, resolveGraphTarget } from "./dependents.ts";
import { fileLinks, importCircles, type Links, shortestCircle } from "./links.ts";
import { manyDefinitionsView } from "./many-definitions.ts";
import { isTestPath, MAX_DEFS } from "./relations.ts";
import type { IndexService } from "./service.ts";
import { partial } from "./views.ts";

export const REPORT_CHARS = 8000;
const FIRST_INDEX_WAIT_MS = 20_000;
const TOP_FILES = 10;
const TOP_CIRCLES = 5;
const MAX_CIRCLE_SHOWN = 6;
const MAX_USES = 20;

/** `found` is false when there is nothing worth passing on to the agent. */
export interface GraphReport {
  text: string;
  found: boolean;
}

export async function graphReport(svc: IndexService, text: string, waitMs = FIRST_INDEX_WAIT_MS): Promise<GraphReport> {
  if (!(await indexed(svc, waitMs))) return { text: "Still indexing this project; run /graph again in a moment.", found: false };
  if (text === "") return done([...overview(svc), ...gaps(svc)]);
  const { target, candidates } = await resolveGraphTarget(svc, text);
  if (!target) {
    const near = candidates.length > 0 ? `Several files end in "${text}":\n${candidates.join("\n")}` : missing(svc, text);
    return { text: sanitizeText([near, ...gaps(svc)].join("\n")), found: false };
  }
  if (target.kind === "symbol" && target.defs.length > MAX_DEFS) {
    return done([await manyDefinitionsView(svc, target.name) ?? "", "Run /graph with one path#Name for a full report.", ...gaps(svc)]);
  }
  const where = target.kind === "symbol" ? target.defs.map((d) => `defined ${d.handle} L${d.line}-${d.endLine}`) : [];
  const dependents = dependentsOf(svc, target);
  return done([...where, renderDependents({ ...dependents, notes: dependents.notes.filter((n) => n !== partial(svc).trim()) }), ...(await usesOf(svc, target)), ...gaps(svc)]);
}

async function indexed(svc: IndexService, waitMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), waitMs);
  });
  // refresh() also waits for an index already being built, which `dirty` does not show.
  const ready = svc.refresh().then(() => true);
  ready.catch(() => undefined);
  try {
    return await Promise.race([ready, late]);
  } finally {
    clearTimeout(timer);
  }
}

function done(lines: readonly string[]): GraphReport {
  const text = sanitizeText(lines.join("\n"));
  if (text.length <= REPORT_CHARS) return { text, found: true };
  const cut = text.lastIndexOf("\n", REPORT_CHARS);
  const kept = text.slice(0, cut > 0 ? cut : REPORT_CHARS);
  return { text: `${kept}\n(report cut: ${text.slice(kept.length).trim().split("\n").length} more lines)`, found: true };
}

function missing(svc: IndexService, text: string): string {
  const like = `%${text.replace(/[%_\\]/g, "\\$&")}%`;
  const names = svc.db.query(
    "SELECT DISTINCT nm.text AS name FROM names nm JOIN nodes n ON n.name_id = nm.id WHERE nm.text LIKE ? ESCAPE '\\' AND n.local = 0 ORDER BY length(nm.text), nm.text LIMIT 8",
  ).all(like) as { name: string }[];
  const near = names.length > 0 ? ` Close names: ${names.map((n) => n.name).join(", ")}.` : "";
  return `No indexed file or symbol "${text}".${near}`;
}

async function usesOf(svc: IndexService, target: GraphTarget): Promise<string[]> {
  if (target.kind === "file") {
    const links = fileLinks(svc);
    const at = links.at.get(target.path);
    const uses = at === undefined ? [] : links.uses[at]!.map((i) => links.paths[i]!);
    const unsure = at === undefined ? 0 : links.unsureUses[at]!.length;
    return [
      `uses ${uses.length} project file${uses.length === 1 ? "" : "s"}`,
      ...capped(uses.map((p) => `uses ${p}`), MAX_USES, "used files"),
      ...(unsure > 0 ? [`some imports match several files of the same name (${unsure} possible), so those are left out`] : []),
    ];
  }
  const seen = new Map<string, string>();
  for (const d of target.defs) {
    for (const u of await rangeDefinitions(svc, d.path, d.line, d.endLine, MAX_USES + 1)) {
      seen.set(u.handle, `uses ${u.handle} L${u.line}${u.via === "name" ? " (name match only)" : ""}`);
    }
  }
  if (seen.size === 0) return ["uses nothing else found in the project"];
  const shown = [...seen.values()].slice(0, MAX_USES);
  return seen.size > shown.length ? [...shown, "(more used symbols were left out)"] : shown;
}

function overview(svc: IndexService): string[] {
  const links = fileLinks(svc);
  const source = links.paths.map((path, i) => ({ path, i })).filter((f) => !isTestPath(f.path));
  const used = source.map((f) => ({ ...f, by: links.usedBy[f.i]!.length })).filter((f) => f.by > 0).sort((a, b) => b.by - a.by || (a.path < b.path ? -1 : 1));
  const sizes = svc.db.query("SELECT path, size FROM files ORDER BY size DESC, path").all() as { path: string; size: number }[];
  const large = sizes.filter((f) => !isTestPath(f.path)).slice(0, TOP_FILES);
  return [
    `Project map: ${links.paths.length} indexed files (${source.length} source, ${links.paths.length - source.length} test)`,
    "",
    "Most used files:",
    ...(used.length === 0 ? ["none found"] : used.slice(0, TOP_FILES).map((f) => `${f.path}: used by ${f.by}, uses ${links.uses[f.i]!.length}`)),
    "",
    ...circleLines(links),
    "",
    "Largest source files:",
    ...large.map((f) => `${f.path}: ${Math.max(1, Math.round(f.size / 1024))} KB`),
  ];
}

function circleLines(links: Links): string[] {
  const circles = importCircles(links);
  if (circles.length === 0) return ["Import circles: none found"];
  return [
    `Import circles: ${circles.length} (type-only imports count too)`,
    ...capped(circles.map((group) => {
      const loop = shortestCircle(links, group).map((i) => links.paths[i]!);
      const shown = loop.length > MAX_CIRCLE_SHOWN ? [...loop.slice(0, MAX_CIRCLE_SHOWN), "…"] : loop;
      return `${group.length} files, for example ${[...shown, loop[0]!].join(" -> ")}`;
    }), TOP_CIRCLES, "circles"),
  ];
}

function gaps(svc: IndexService): string[] {
  const s = svc.lastFull;
  const out: string[] = [];
  const missed = partial(svc).trim();
  if (missed) out.push(missed);
  if (s && s.tooLarge > 0) out.push(`(${s.tooLarge} file${s.tooLarge === 1 ? "" : "s"} too large to index)`);
  const other = Object.entries(s?.otherCode ?? {}).sort((a, b) => b[1] - a[1]);
  if (other.length > 0) out.push(`Not covered (only TypeScript, JavaScript and Python are read): ${other.slice(0, 6).map(([lang, n]) => `${n} ${lang}`).join(", ")}${other.length > 6 ? `, and ${other.length - 6} more languages` : ""}`);
  return out.length > 0 ? ["", ...out] : out;
}

function capped(lines: readonly string[], cap: number, what: string): string[] {
  return lines.length > cap ? [...lines.slice(0, cap), `(+${lines.length - cap} more ${what})`] : [...lines];
}

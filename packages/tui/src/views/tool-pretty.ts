export interface PrettyResult {
  summary: string;
  body?: string;
}

function parse(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined || !text.startsWith("{")) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readFile(v: Record<string, unknown>): PrettyResult | null {
  if (typeof v["content"] !== "string") return null;
  const content = v["content"] as string;
  const lines = content.replace(/\n$/, "").split("\n").length;
  return { summary: `${lines} line${lines === 1 ? "" : "s"}${v["truncated"] === true ? " (truncated)" : ""}`, body: content };
}

function listDir(v: Record<string, unknown>): PrettyResult | null {
  if (!Array.isArray(v["entries"])) return null;
  const names = (v["entries"] as unknown[]).map((e) => {
    const r = e as { path?: unknown; type?: unknown };
    return typeof r.path === "string" ? `${r.path}${r.type === "dir" ? "/" : ""}` : "?";
  });
  return { summary: `${names.length} entr${names.length === 1 ? "y" : "ies"}`, body: names.join("\n") };
}

function todo(v: Record<string, unknown>): PrettyResult | null {
  const c = v["counts"] as Record<string, unknown> | undefined;
  if (!c || typeof c !== "object") return null;
  const parts = [["done", c["done"]], ["in progress", c["in_progress"]], ["pending", c["pending"]]]
    .filter(([, n]) => typeof n === "number" && n > 0)
    .map(([label, n]) => `${n} ${label}`);
  return { summary: parts.length > 0 ? parts.join(" · ") : "empty" };
}

const FORMATTERS: Record<string, (v: Record<string, unknown>) => PrettyResult | null> = {
  read_file: readFile,
  list_dir: listDir,
  todo,
};

function skillResult(text: string | undefined): PrettyResult | null {
  if (text === undefined) return null;
  const opened = /^<untrusted-skill\s+name="([^"]*)"/.exec(text);
  if (opened) {
    const name = opened[1]!.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    return { summary: `opened skill ${name}`, body: text };
  }
  if (text.startsWith("<untrusted-skills>")) {
    const count = text.split("\n").filter((l) => l.startsWith("- ")).length;
    return { summary: `${count} skill${count === 1 ? "" : "s"}`, body: text };
  }
  return null;
}

export function prettyToolResult(tool: string, text: string | undefined): PrettyResult | null {
  if (tool === "skill") return skillResult(text);
  const fmt = FORMATTERS[tool];
  if (!fmt) return null;
  const v = parse(text);
  return v ? fmt(v) : null;
}

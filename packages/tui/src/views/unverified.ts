export function splitUnverified(text: string): { body: string; items: string[] | null } {
  const lines = text.split("\n");
  let head = -1;
  let firstRemainder = "";
  for (let i = 0; i < lines.length; i++) {
    const remainder = headerRemainder(lines[i]!);
    if (remainder !== null) {
      head = i;
      firstRemainder = remainder;
    }
  }
  if (head === -1) return { body: text, items: null };
  const raw: string[] = [];
  if (firstRemainder.trim() !== "") raw.push(cleanItem(firstRemainder));
  for (let i = head + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    const cleaned = cleanItem(line);
    if (cleaned !== "") raw.push(cleaned);
  }
  const items = raw.filter((s) => s !== "");
  if (items.length === 0) return { body: lines.slice(0, head).join("\n").replace(/\n+$/, ""), items: null };
  if (items.length === 1 && isNone(items[0]!)) {
    return { body: lines.slice(0, head).join("\n").replace(/\n+$/, ""), items: null };
  }
  return { body: lines.slice(0, head).join("\n").replace(/\n+$/, ""), items };
}

function headerRemainder(line: string): string | null {
  const m = line.match(/^\s*[#>*\-+\d.\s]*(\*\*|__|\*|_)?\s*unverified\s*(\*\*|__|\*|_)?\s*:\s*(.*)$/i);
  if (!m) return null;
  return stripBold(m[3] ?? "");
}

function stripBold(s: string): string {
  return s.replace(/^\s*(\*\*|__|\*|_)+\s*/, "").replace(/\s*(\*\*|__|\*|_)+\s*$/, "").trim();
}

function cleanItem(line: string): string {
  let s = line.trim();
  s = s.replace(/^(#{1,6}\s+|>\s*)+/, "").trim();
  s = s.replace(/^([\-*+]\s+|\d+[.)]\s+)/, "").trim();
  s = stripBold(s);
  return s;
}

function isNone(s: string): boolean {
  const norm = s
    .toLowerCase()
    .replace(/[*_`#>\-+[\]()]+/g, "")
    .replace(/["'“”‘’.,;:!?]+/g, "")
    .trim();
  return norm === "none";
}

export interface KeyBlock {
  key: string;
  inline: string;
  lines: string[];
}

interface ScalarResult {
  value?: string;
  error?: string;
}

function quoteOpensAt(s: string, i: number): boolean {
  if (i === 0) return true;
  const prev = s[i - 1]!;
  return prev === " " || prev === "\t" || prev === "," || prev === "[";
}

export function stripComment(s: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote === "'") {
      if (ch === "'") {
        if (s[i + 1] === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if ((ch === "'" || ch === '"') && quoteOpensAt(s, i)) {
      quote = ch;
    } else if (ch === "#" && (i === 0 || s[i - 1] === " " || s[i - 1] === "\t")) {
      return s.slice(0, i);
    }
  }
  return s;
}

function parseQuotedSingle(raw: string): ScalarResult {
  let out = "";
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "'") {
      if (raw[i + 1] === "'") {
        out += "'";
        i++;
        continue;
      }
      if (raw.slice(i + 1).trim() !== "") return { error: "unexpected text after single-quoted string" };
      return { value: out };
    }
    out += ch;
  }
  return { error: "unterminated single-quoted string" };
}

function parseQuotedDouble(raw: string): ScalarResult {
  let out = "";
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '"') {
      if (raw.slice(i + 1).trim() !== "") return { error: "unexpected text after double-quoted string" };
      return { value: out };
    }
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i++;
    if (i >= raw.length) return { error: "unterminated escape sequence" };
    const esc = raw[i]!;
    const simple: Record<string, string> = {
      "0": "\0",
      a: "\x07",
      b: "\b",
      t: "\t",
      "\t": "\t",
      n: "\n",
      v: "\v",
      f: "\f",
      r: "\r",
      e: "\x1b",
      " ": " ",
      '"': '"',
      "/": "/",
      "\\": "\\",
      N: "\u0085",
      _: "\u00a0",
      L: "\u2028",
      P: "\u2029",
    };
    if (esc in simple) {
      out += simple[esc];
      continue;
    }
    if (esc === "x" || esc === "u" || esc === "U") {
      const len = esc === "x" ? 2 : esc === "u" ? 4 : 8;
      const hex = raw.slice(i + 1, i + 1 + len);
      if (hex.length !== len || !/^[0-9a-fA-F]+$/.test(hex)) return { error: `invalid \\${esc} escape` };
      const code = Number.parseInt(hex, 16);
      if (code > 0x10ffff) return { error: `invalid \\${esc} escape` };
      out += esc === "u" ? String.fromCharCode(code) : String.fromCodePoint(code);
      i += len;
      continue;
    }
    return { error: `unknown escape sequence \\${esc}` };
  }
  return { error: "unterminated double-quoted string" };
}

function parseScalar(input: string): ScalarResult {
  const raw = input.trim();
  if (raw === "") return { value: "" };
  const first = raw[0]!;
  if (first === "&" || first === "*" || first === "!") {
    return { error: "YAML anchors, tags and aliases are not allowed" };
  }
  if (first === "'") return parseQuotedSingle(raw);
  if (first === '"') return parseQuotedDouble(raw);
  return { value: raw };
}

function splitQuoteAware(input: string, sep: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") {
        if (input[i + 1] === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if ((ch === "'" || ch === '"') && quoteOpensAt(input, i)) quote = ch;
    else if (ch === sep) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function parseInlineList(clean: string): { value?: string[]; error?: string } {
  const raw = clean.trim();
  if (!raw.startsWith("[")) return { error: "expected an inline list" };
  let quote: '"' | "'" | null = null;
  let close = -1;
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") {
        if (raw[i + 1] === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if ((ch === "'" || ch === '"') && quoteOpensAt(raw, i)) quote = ch;
    else if (ch === "[") return { error: "nested lists are not supported" };
    else if (ch === "]") {
      close = i;
      break;
    }
  }
  if (close === -1) return { error: "unterminated inline list" };
  if (raw.slice(close + 1).trim() !== "") return { error: "unexpected text after inline list" };
  const inner = raw.slice(1, close).trim();
  if (inner === "") return { value: [] };
  const items = splitQuoteAware(inner, ",");
  const value: string[] = [];
  for (const part of items) {
    const trimmed = part.trim();
    if (trimmed === "") return { error: "empty item in inline list" };
    const parsed = parseScalar(trimmed);
    if (parsed.error !== undefined) return { error: parsed.error };
    value.push(parsed.value!);
  }
  return { value };
}

function splitListText(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed === "") return [];
  if (trimmed.includes(",")) {
    return trimmed
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part !== "");
  }
  return trimmed.split(/\s+/).filter((part) => part !== "");
}

function leadingIndent(line: string): { indent?: number; error?: string } {
  let indent = 0;
  while (indent < line.length && (line[indent] === " " || line[indent] === "\t")) {
    if (line[indent] === "\t") return { error: "tabs are not allowed for indentation" };
    indent++;
  }
  return { indent };
}

export function blockScalar(style: "|" | ">", chomp: "" | "-" | "+", lines: string[]): { value?: string; error?: string } {
  const content: string[] = [];
  let indent: number | null = null;
  for (const line of lines) {
    if (line.trim() === "") {
      content.push("");
      continue;
    }
    const lead = leadingIndent(line);
    if (lead.error !== undefined) return { error: lead.error };
    const n = lead.indent!;
    if (indent === null) {
      if (n === 0) return { error: "block text must be indented" };
      indent = n;
    }
    if (n < indent) return { error: "block text is not indented enough" };
    content.push(line.slice(indent));
  }
  if (content.every((line) => line === "")) {
    return { value: chomp === "+" ? "\n".repeat(content.length) : "" };
  }
  let trailing = 0;
  while (trailing < content.length && content[content.length - 1 - trailing] === "") trailing++;
  const core = content.slice(0, content.length - trailing);
  let out: string;
  if (style === "|") {
    out = core.join("\n");
  } else {
    out = "";
    for (let i = 0; i < core.length; i++) {
      const line = core[i]!;
      if (i > 0) {
        const prev = core[i - 1]!;
        if (prev === "" || line === "" || /^[ \t]/.test(prev) || /^[ \t]/.test(line)) out += "\n";
        else out += " ";
      }
      out += line;
    }
  }
  if (chomp !== "-" && out !== "") out += "\n";
  if (chomp === "+") out += "\n".repeat(trailing);
  return { value: out };
}

export function parseListField(inline: string, lines: string[]): { value?: string[]; error?: string } {
  const clean = stripComment(inline).trim();
  if (clean !== "") {
    if (clean.startsWith("|") || clean.startsWith(">")) return { error: "block text is not a list" };
    if (clean.startsWith("[")) return parseInlineList(clean);
    const parsed = parseScalar(clean);
    if (parsed.error !== undefined) return { error: parsed.error };
    return { value: splitListText(parsed.value!) };
  }
  const value: string[] = [];
  for (const line of lines) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const lead = leadingIndent(line);
    if (lead.error !== undefined) return { error: lead.error };
    if (lead.indent === 0) return { error: "list items must be indented" };
    const body = line.slice(lead.indent);
    const match = /^-(?:[ \t]+(.*)|[ \t]*)$/.exec(body);
    if (!match) return { error: "expected a list item starting with -" };
    const item = stripComment(match[1] ?? "").trim();
    if (item === "") return { error: "list item is empty" };
    const parsed = parseScalar(item);
    if (parsed.error !== undefined) return { error: parsed.error };
    value.push(parsed.value!);
  }
  return { value };
}

export function parseMetadata(lines: string[]): { value?: string[]; error?: string } {
  let baseIndent: number | null = null;
  let requiresTools: string[] = [];
  let seenRequires = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      i++;
      continue;
    }
    const lead = leadingIndent(line);
    if (lead.error !== undefined) return { error: lead.error };
    if (baseIndent === null) baseIndent = lead.indent!;
    if (lead.indent! < baseIndent) return { error: "metadata is not indented consistently" };
    if (lead.indent! > baseIndent) return { error: "unexpected indentation in metadata" };
    const body = line.slice(baseIndent);
    if (body.startsWith("-")) return { error: "metadata must be a map" };
    const match = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(body);
    if (!match) return { error: "metadata line must be key: value" };
    const key = match[1]!;
    const inline = match[2] ?? "";
    const blockLines: string[] = [];
    i++;
    while (i < lines.length) {
      const next = lines[i]!;
      if (next.trim() === "") {
        blockLines.push(next);
        i++;
        continue;
      }
      const nextLead = leadingIndent(next);
      if (nextLead.error !== undefined) return { error: nextLead.error };
      if (nextLead.indent! <= baseIndent) break;
      blockLines.push(next);
      i++;
    }
    if (key === "requires-tools") {
      if (seenRequires) return { error: 'duplicate key "metadata.requires-tools"' };
      seenRequires = true;
      const parsed = parseListField(inline, blockLines);
      if (parsed.error !== undefined) return { error: parsed.error };
      requiresTools = parsed.value!;
    }
  }
  return { value: requiresTools };
}

export function extractBlocks(lines: string[]): { blocks?: KeyBlock[]; error?: string } {
  const blocks: KeyBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const text = lines[i]!;
    if (text.trim() === "" || text.trimStart().startsWith("#")) {
      i++;
      continue;
    }
    const lead = leadingIndent(text);
    if (lead.error !== undefined) return { error: lead.error };
    if (lead.indent! > 0) return { error: "unexpected indentation in frontmatter" };
    const match = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(text);
    if (!match) return { error: "frontmatter line must be key: value" };
    const key = match[1]!;
    const inline = match[2] ?? "";
    const blockLines: string[] = [];
    i++;
    while (i < lines.length) {
      const next = lines[i]!;
      if (next.trim() === "") {
        blockLines.push(next);
        i++;
        continue;
      }
      const nextLead = leadingIndent(next);
      if (nextLead.error !== undefined) return { error: nextLead.error };
      if (nextLead.indent! === 0) break;
      blockLines.push(next);
      i++;
    }
    blocks.push({ key, inline, lines: blockLines });
  }
  return { blocks };
}

export function parseScalarField(block: KeyBlock): { value?: string; error?: string } {
  const clean = stripComment(block.inline).trim();
  if (/^[|>]/.test(clean)) {
    const header = /^([|>])([+-]?)$/.exec(clean);
    if (!header) return { error: "invalid block text header" };
    return blockScalar(header[1] as "|" | ">", (header[2] ?? "") as "" | "-" | "+", block.lines);
  }
  const meaningful = block.lines.filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
  if (clean !== "" && meaningful.length > 0) {
    return { error: `unexpected indented text after ${block.key}` };
  }
  if (clean === "" && meaningful.length > 0) {
    return { error: `${block.key} must be a single line or a | or > block` };
  }
  if (clean === "") return { value: "" };
  return parseScalar(clean);
}

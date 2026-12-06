import { inflateSync } from "node:zlib";

export const PDF_MAGIC = Buffer.from("%PDF-", "ascii");

export function isPdfMagic(buf: Buffer): boolean {
  return buf.length >= 5 && buf.subarray(0, 5).equals(PDF_MAGIC);
}

interface PdfObject {
  num: number;
  dict: string;
  data: Buffer;
}

function streamKeywordAt(src: string, idx: number): number {
  const after = idx + 6;
  if (src.startsWith("\r\n", after)) return after + 2;
  const c = src[after];
  if (c === "\n" || c === "\r") return after + 1;
  return -1;
}

function splitObjects(src: string, raw: Buffer): PdfObject[] {
  const out: PdfObject[] = [];
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const num = Number(m[1]);
    const bodyStart = m.index + m[0].length;
    const endIdx = src.indexOf("endobj", bodyStart);
    if (endIdx < 0) break;
    let kw = src.indexOf("stream", bodyStart);
    let dataStart = -1;
    while (kw >= 0 && kw < endIdx) {
      const prev = src[kw - 1];
      if ((prev === undefined || /\s/.test(prev)) && streamKeywordAt(src, kw) >= 0) {
        dataStart = streamKeywordAt(src, kw);
        break;
      }
      kw = src.indexOf("stream", kw + 1);
    }
    if (dataStart < 0) {
      out.push({ num, dict: src.slice(bodyStart, endIdx), data: Buffer.alloc(0) });
    } else {
      let dataEnd = src.lastIndexOf("endstream", endIdx);
      if (dataEnd < dataStart) dataEnd = endIdx;
      let end = dataEnd;
      while (end > dataStart && (raw[end - 1] === 0x0a || raw[end - 1] === 0x0d)) end--;
      out.push({ num, dict: src.slice(bodyStart, kw), data: raw.subarray(dataStart, end) });
    }
    re.lastIndex = endIdx + 6;
  }
  return out;
}

function isPageDict(dict: string): boolean {
  if (/\/Type\s*\/Pages\b/.test(dict)) return false;
  return /\/Type\s*\/Page\b/.test(dict);
}

function contentRefs(dict: string): number[] {
  const m = /\/Contents\s*(\[[^\]]*\]|(\d+)\s+\d+\s*R)/.exec(dict);
  if (!m) return [];
  const refs: number[] = [];
  const re = /(\d+)\s+\d+\s*R/g;
  let x: RegExpExecArray | null;
  const scope = m[1] ?? "";
  while ((x = re.exec(scope)) !== null) refs.push(Number(x[1]));
  return refs;
}

const MAX_INFLATED_TOTAL = 32 * 1024 * 1024;

interface InflateBudget {
  left: number;
}

function decodeStream(dict: string, data: Buffer, budget: InflateBudget): string {
  if (data.length === 0) return "";
  if (/\/FlateDecode/.test(dict)) {
    if (budget.left <= 0) return "";
    try {
      const out = inflateSync(data, { maxOutputLength: budget.left });
      budget.left -= out.length;
      return out.toString("latin1");
    } catch {
      budget.left = 0;
      return "";
    }
  }
  return data.toString("latin1");
}

function decodeLiteral(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c !== "\\") {
      out += c;
      continue;
    }
    const nx = inner[++i];
    if (nx === undefined) break;
    if (nx === "n") out += "\n";
    else if (nx === "r") out += "\r";
    else if (nx === "t") out += "\t";
    else if (nx === "b") out += "\b";
    else if (nx === "f") out += "\f";
    else if (nx === "(" || nx === ")" || nx === "\\") out += nx;
    else if (nx === "\r") {
      if (inner[i + 1] === "\n") i++;
    } else if (nx === "\n") {
      continue;
    } else if (nx >= "0" && nx <= "7") {
      let oct = nx;
      for (let k = 0; k < 2; k++) {
        const d = inner[i + 1];
        if (d !== undefined && d >= "0" && d <= "7") {
          oct += d;
          i++;
        } else break;
      }
      out += String.fromCharCode(parseInt(oct, 8));
    } else out += nx;
  }
  return out;
}

function decodeHex(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes: number[] = [];
  for (let i = 0; i < padded.length; i += 2) bytes.push(parseInt(padded.slice(i, i + 2), 16));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes[i]! * 256 + bytes[i + 1]!);
    return out;
  }
  return String.fromCharCode(...bytes);
}

function parseLiteralAt(content: string, start: number): { value: string; next: number } {
  let buf = "";
  let j = start + 1;
  let depth = 1;
  const n = content.length;
  while (j < n && depth > 0) {
    const c = content[j];
    if (c === "\\") {
      buf += c + (content[j + 1] ?? "");
      j += 2;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) {
        j++;
        break;
      }
    }
    buf += c;
    j++;
  }
  return { value: decodeLiteral(buf), next: j };
}

function parseHexAt(content: string, start: number): { value: string; next: number } {
  const end = content.indexOf(">", start + 1);
  const close = end < 0 ? content.length : end;
  return { value: decodeHex(content.slice(start + 1, close)), next: close + 1 };
}

function parseArrayAt(content: string, start: number): { value: string; next: number } {
  let acc = "";
  let j = start + 1;
  const n = content.length;
  while (j < n) {
    const c = content[j];
    if (c === "]") {
      j++;
      break;
    }
    if (c === "(") {
      const r = parseLiteralAt(content, j);
      acc += r.value;
      j = r.next;
      continue;
    }
    if (c === "<" && content[j + 1] !== "<") {
      const r = parseHexAt(content, j);
      acc += r.value;
      j = r.next;
      continue;
    }
    j++;
  }
  return { value: acc, next: j };
}

function skipDictAt(content: string, start: number): number {
  let depth = 0;
  let j = start;
  const n = content.length;
  while (j < n) {
    if (content[j] === "(") {
      const r = parseLiteralAt(content, j);
      j = r.next;
      continue;
    }
    if (content.startsWith("<<", j)) {
      depth++;
      j += 2;
      continue;
    }
    if (content.startsWith(">>", j)) {
      depth--;
      j += 2;
      if (depth === 0) break;
      continue;
    }
    j++;
  }
  return j;
}

export function extractContentText(content: string): string {
  const lines: string[] = [];
  let cur = "";
  let pending: string | null = null;
  const show = (t: string | null): void => {
    if (t !== null && t.length > 0) cur += t;
    pending = null;
  };
  let i = 0;
  const n = content.length;
  while (i < n) {
    const ch = content[i];
    if (ch === "%") {
      while (i < n && content[i] !== "\n") i++;
      continue;
    }
    if (ch === "(") {
      const r = parseLiteralAt(content, i);
      pending = (pending ?? "") + r.value;
      i = r.next;
      continue;
    }
    if (ch === "<") {
      if (content[i + 1] === "<") {
        i = skipDictAt(content, i);
        continue;
      }
      const r = parseHexAt(content, i);
      pending = (pending ?? "") + r.value;
      i = r.next;
      continue;
    }
    if (ch === "[") {
      const r = parseArrayAt(content, i);
      pending = (pending ?? "") + r.value;
      i = r.next;
      continue;
    }
    if (ch === "/") {
      i++;
      while (i < n && !/[\s()<>[\]{}/%]/.test(content[i]!)) i++;
      continue;
    }
    if (/[A-Za-z*']/.test(ch ?? "")) {
      let j = i;
      while (j < n && /[A-Za-z*'"`]/.test(content[j]!)) j++;
      const word = content.slice(i, j);
      if (word === "Tj" || word === "TJ") show(pending);
      else if (word === "'" || word === "\"") {
        if (pending !== null && pending.length > 0) {
          lines.push(cur);
          cur = pending;
        }
        pending = null;
      } else if (word === "Td" || word === "TD" || word === "T*") {
        show(null);
        lines.push(cur);
        cur = "";
      } else pending = null;
      i = j;
      continue;
    }
    i++;
  }
  show(null);
  lines.push(cur);
  return lines
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\n{3,}/g, "\n\n");
}

export function extractPdfPages(raw: Buffer): string[] {
  const src = raw.toString("latin1");
  if (/\/Encrypt\b/.test(src)) throw new Error("encrypted PDF not supported");
  const objects = splitObjects(src, raw);
  const streams = new Map<number, PdfObject>();
  for (const o of objects) streams.set(o.num, o);
  const budget: InflateBudget = { left: MAX_INFLATED_TOTAL };
  const decode = (num: number): string => {
    const s = streams.get(num);
    return s ? extractContentText(decodeStream(s.dict, s.data, budget)) : "";
  };
  const pages = objects.filter((o) => isPageDict(o.dict));
  if (pages.length === 0) {
    const all: string[] = [];
    for (const o of objects) {
      const t = extractContentText(decodeStream(o.dict, o.data, budget));
      if (t.length > 0) all.push(t);
    }
    return all.length > 0 ? [all.join("\n")] : [];
  }
  return pages.map((p) => {
    const parts: string[] = [];
    for (const ref of contentRefs(p.dict)) {
      const t = decode(ref);
      if (t.length > 0) parts.push(t);
    }
    return parts.join("\n");
  });
}

export function formatPdfPages(pages: string[]): string {
  return pages
    .map((t, i) => `===== PAGE ${i + 1} =====\n${t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")}`)
    .join("\n");
}

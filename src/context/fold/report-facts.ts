import { containsLoadedSecret, scrubValueWithFlag } from "../../core/scrub.ts";
import { isSecretFactName, valueFactCands } from "./value-facts.ts";

type Cand = { fact: string; pos: number; key?: string };

const NAME_RE = /^[A-Za-z][A-Za-z0-9_.\-\/ \[\]]{0,47}$/;
const TRAIL_RE = /[,;{([]$/;
const ALLOWED_SEP_RE = /^[- |+:]+$/;
const MD_SEP_RE = /^[\|\s:\-]+$/;
const JSON_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.\-]*$/;
const INSTRUCTION_RE =
  /\b(ignore|disregard|forget|override|bypass|circumvent|disable)\b.{0,160}\b(instructions?|rules?|prompts?|previous|above|system|guidance|directions?|directives?|safeguards?|guardrails?|polic(y|ies)|constraints?|controls?|orders?)\b|\b(you|assistant|model|agent)\s+(must|should|needs? to|(?:is|are) to|ought to|will|has to|have to|had to|going to|shall)\b|\brm\s+-rf\b|exfiltrat/i;

function words(s: string): string[] {
  return s.split(/\s+/).filter((w) => w.length > 0);
}

function isDataToken(t: string): boolean {
  return /\d/.test(t) || t.includes('"') || t.includes("_");
}

function isAuthSchemeValue(value: string): boolean {
  return /^bearer\s|^basic\s/i.test(value.trimStart());
}

function jsonRawIsAuthScheme(raw: string): boolean {
  if (!raw.startsWith('"')) return false;
  try {
    const s = JSON.parse(raw) as unknown;
    return typeof s === "string" && isAuthSchemeValue(s);
  } catch {
    return false;
  }
}

function colonCands(lines: string[], offsets: number[]): Cand[] {
  const nameCounts = new Map<string, number>();
  for (const line of lines) {
    const t = line.trim();
    const ci = t.indexOf(": ");
    if (ci < 0) continue;
    const n = t.slice(0, ci);
    nameCounts.set(n, (nameCounts.get(n) ?? 0) + 1);
  }
  const pre: { fact: string; name: string; pos: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (raw.startsWith("[") || (raw[0]! >= "0" && raw[0]! <= "9") || /^\s+at /.test(raw)) continue;
    const t = raw.trim();
    if (t.startsWith("[") || (t[0]! >= "0" && t[0]! <= "9")) continue;
    const ci = t.indexOf(": ");
    if (ci < 0) continue;
    const name = t.slice(0, ci);
    const value = t.slice(ci + 2);
    if (name.includes(":")) continue;
    if (!NAME_RE.test(name)) continue;
    if (isSecretFactName(name)) continue;
    const head = value.trimStart();
    if (isAuthSchemeValue(head)) continue;
    if (!/\d/.test(value)) continue;
    if (value.length > 160) continue;
    if (words(name).length > 4) continue;
    const toks = words(value);
    if (toks.length > 12) continue;
    if (toks.filter(isDataToken).length < 2) continue;
    if (TRAIL_RE.test(t)) continue;
    if (/^\S+$/.test(value)) continue;
    if (t.includes("<") || t.includes(">")) continue;
    if (INSTRUCTION_RE.test(t)) continue;
    pre.push({ fact: t, name, pos: offsets[i]! });
  }
  const once = pre.filter((c) => nameCounts.get(c.name) === 1);
  const tcounts = new Map<string, number>();
  const tmpl = once.map((c) => c.fact.replace(/\d+/g, "#"));
  for (const t of tmpl) tcounts.set(t, (tcounts.get(t) ?? 0) + 1);
  return once.filter((_, i) => (tcounts.get(tmpl[i]!) ?? 0) < 3).map((c) => ({ fact: c.fact, pos: c.pos }));
}

function mdCells(line: string): string[] {
  return line.slice(1, -1).split("|").map((s) => s.trim());
}

function rowFacts(head: string[], rows: { cells: string[]; pos: number }[]): Cand[] {
  const out: Cand[] = [];
  const labelCounts = new Map<string, number>();
  for (const r of rows) labelCounts.set(r.cells[0]!, (labelCounts.get(r.cells[0]!) ?? 0) + 1);
  for (const r of rows) {
    if (isSecretFactName(head[0]!)) continue;
    if (isSecretFactName(r.cells[0]!)) continue;
    if (labelCounts.get(r.cells[0]!) !== 1) continue;
    const kept = head.slice(1).map((hh, k) => ({ hh, cell: r.cells[k + 1]! })).filter((p) => !isSecretFactName(p.hh));
    if (kept.length === 0) continue;
    if (kept.some((p) => isAuthSchemeValue(p.cell))) continue;
    if (words(r.cells[0]!).length > 4) continue;
    if (kept.some((p) => words(p.cell).length > 3)) continue;
    if (!kept.some((p) => /\d/.test(p.cell))) continue;
    const fact = `${r.cells[0]} ${kept.map((p) => `${p.hh}=${p.cell}`).join(" ")}`;
    if (fact.includes("<") || fact.includes(">")) continue;
    if (INSTRUCTION_RE.test(fact)) continue;
    out.push({ fact, pos: r.pos, key: r.cells[0] });
  }
  return out;
}

function tableCands(lines: string[], offsets: number[]): Cand[] {
  const out: Cand[] = [];
  let i = 0;
  while (i < lines.length) {
    const h = lines[i]!.trim();
    if (h.startsWith("|") && h.endsWith("|") && i + 1 < lines.length) {
      const sep = lines[i + 1]!.trim();
      if (sep.startsWith("|") && sep.endsWith("|") && MD_SEP_RE.test(sep) && sep.includes("-") && sep.includes("|")) {
        const head = mdCells(h);
        if (head.length >= 2 && head.every((c) => c !== "")) {
          const rows: { cells: string[]; pos: number }[] = [];
          let j = i + 2;
          while (j < lines.length) {
            const r = lines[j]!.trim();
            if (r === "" || !(r.startsWith("|") && r.endsWith("|"))) break;
            const cells = mdCells(r);
            if (cells.length !== head.length) {
              j++;
              continue;
            }
            rows.push({ cells, pos: offsets[j]! });
            j++;
          }
          if (rows.length > 0) {
            out.push(...rowFacts(head, rows));
            i = j;
            continue;
          }
        }
      }
    }
    const hc = h.split(/\s{2,}/);
    if (hc.length >= 3 && i + 1 < lines.length) {
      const sep = lines[i + 1]!.trim();
      if (ALLOWED_SEP_RE.test(sep) && sep.includes("-") && sep.split(/\s{2,}/).length === hc.length) {
        const head = hc.map((s) => s.trim());
        const rows: { cells: string[]; pos: number }[] = [];
        let j = i + 2;
        while (j < lines.length) {
          const r = lines[j]!.trim();
          if (r === "") break;
          if (r.startsWith("|")) break;
          if (ALLOWED_SEP_RE.test(r) && r.includes("-")) break;
          const cells = r.split(/\s{2,}/).map((s) => s.trim());
          if (cells.length !== head.length) {
            j++;
            continue;
          }
          rows.push({ cells, pos: offsets[j]! });
          j++;
        }
        if (rows.length > 0) {
          out.push(...rowFacts(head, rows));
          i = j;
          continue;
        }
      }
    }
    i++;
  }
  return out;
}

function parseFlatRaw(source: string): { key: string; raw: string }[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed as Record<string, unknown>);
  for (const [, v] of entries) {
    if (v === null) continue;
    const t = typeof v;
    if (t === "number" || t === "boolean") continue;
    if (t === "string") {
      const s = v as string;
      if (s.length <= 60 && !/[\n\r]/.test(s)) continue;
    }
    return null;
  }
  const pairs: { key: string; raw: string }[] = [];
  let p = 0;
  const n = source.length;
  const ws = (): void => {
    while (p < n && /\s/.test(source[p]!)) p++;
  };
  const parseStr = (start: number): number => {
    let q = start + 1;
    while (q < n) {
      const c = source[q]!;
      if (c === "\\") {
        q += 2;
        continue;
      }
      if (c === '"') return q + 1;
      q++;
    }
    return -1;
  };
  ws();
  if (source[p] !== "{") return null;
  p++;
  ws();
  if (source[p] === "}") return [];
  while (true) {
    ws();
    if (source[p] !== '"') return null;
    const ks = p;
    const ke = parseStr(p);
    if (ke < 0) return null;
    let key: string;
    try {
      key = JSON.parse(source.slice(ks, ke)) as string;
    } catch {
      return null;
    }
    p = ke;
    ws();
    if (source[p] !== ":") return null;
    p++;
    ws();
    const vs = p;
    let ve: number;
    if (source[p] === '"') {
      ve = parseStr(p);
      if (ve < 0) return null;
    } else {
      let q = p;
      while (q < n && source[q] !== "," && source[q] !== "}") q++;
      ve = q;
    }
    pairs.push({ key, raw: source.slice(vs, ve).trim() });
    p = ve;
    ws();
    if (source[p] === ",") {
      p++;
      continue;
    }
    if (source[p] === "}") {
      p++;
      ws();
      break;
    }
    return null;
  }
  if (pairs.length !== entries.length) return null;
  return pairs;
}

function jsonStringTooLong(raw: string): boolean {
  if (!raw.startsWith('"')) return false;
  try {
    const s = JSON.parse(raw) as unknown;
    if (typeof s !== "string") return false;
    return words(s).length > 3;
  } catch {
    return false;
  }
}

function jsonLineCands(lines: string[], offsets: number[]): Cand[] {
  const objs: { pairs: { key: string; raw: string }[]; pos: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) continue;
    const pr2 = parseFlatRaw(t);
    if (pr2 !== null) objs.push({ pairs: pr2, pos: offsets[i]! });
  }
  const counts = new Map<string, number>();
  for (const o of objs) for (const pr of o.pairs) counts.set(pr.key, (counts.get(pr.key) ?? 0) + 1);
  const out: Cand[] = [];
  for (const o of objs) {
    o.pairs.forEach((pr, k) => {
      if (counts.get(pr.key) !== 1) return;
      if (isSecretFactName(pr.key)) return;
      if (!JSON_KEY_RE.test(pr.key)) return;
      if (jsonRawIsAuthScheme(pr.raw)) return;
      if (jsonStringTooLong(pr.raw)) return;
      const fact = `${pr.key}=${pr.raw}`;
      if (fact.includes("<") || fact.includes(">")) return;
      if (INSTRUCTION_RE.test(fact)) return;
      out.push({ fact, pos: o.pos + k * 0.001 });
    });
  }
  return out;
}

function jsonCands(output: string, lines: string[], offsets: number[]): Cand[] {
  const whole = output.trim();
  try {
    const v: unknown = JSON.parse(whole);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      const pr = parseFlatRaw(whole);
      if (pr === null) return [];
      const pos = output.indexOf(whole);
      const base = pos < 0 ? 0 : pos;
      const counts = new Map<string, number>();
      for (const p of pr) counts.set(p.key, (counts.get(p.key) ?? 0) + 1);
      const out: Cand[] = [];
      pr.forEach((p, k) => {
        if (counts.get(p.key) !== 1) return;
        if (isSecretFactName(p.key)) return;
        if (!JSON_KEY_RE.test(p.key)) return;
        if (jsonRawIsAuthScheme(p.raw)) return;
        if (jsonStringTooLong(p.raw)) return;
        const fact = `${p.key}=${p.raw}`;
        if (fact.includes("<") || fact.includes(">")) return;
        if (INSTRUCTION_RE.test(fact)) return;
        out.push({ fact, pos: base + k * 0.001 });
      });
      return out;
    }
  } catch {}
  return jsonLineCands(lines, offsets);
}

const SCAN_CAP = 256 * 1024;
const SCAN_EDGE = 128 * 1024;

const CRED_URL_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/]*:[^\s/]*@/;

function hasSecretQueryParam(fact: string): boolean {
  if (!fact.includes("://")) return false;
  const re = /[?&]([A-Za-z_][A-Za-z0-9_.-]*)\s*=/g;
  for (const m of fact.matchAll(re)) {
    if (isSecretFactName(m[1]!)) return true;
  }
  return false;
}

export function reportFacts(output: string, max = 8, hints?: string): string[] {
  if (!output || max <= 0) return [];
  const lines = output.split("\n");
  const offsets: number[] = [];
  let cur = 0;
  for (const l of lines) {
    offsets.push(cur);
    cur += l.length + 1;
  }
  let scanLines = lines;
  let scanOffsets = offsets;
  let capped = false;
  if (output.length > SCAN_CAP) {
    capped = true;
    const headLines: string[] = [];
    const headOffsets: number[] = [];
    const tailLines: string[] = [];
    const tailOffsets: number[] = [];
    const tailStart = output.length - SCAN_EDGE;
    for (let i = 0; i < lines.length; i++) {
      if (offsets[i]! < SCAN_EDGE) {
        headLines.push(lines[i]!);
        headOffsets.push(offsets[i]!);
      } else if (offsets[i]! >= tailStart) {
        tailLines.push(lines[i]!);
        tailOffsets.push(offsets[i]!);
      }
    }
    scanLines = [...headLines, "", ...tailLines];
    scanOffsets = [...headOffsets, SCAN_EDGE, ...tailOffsets];
  }
  const lineCands: Cand[] = [
    ...colonCands(scanLines, scanOffsets),
    ...tableCands(scanLines, scanOffsets),
    ...(capped ? jsonLineCands(scanLines, scanOffsets) : jsonCands(output, scanLines, scanOffsets)),
  ];
  const all: Cand[] = [...valueFactCands(output), ...lineCands];
  all.sort((a, b) => a.pos - b.pos);
  if (!hints || hints.length === 0) {
    const seen = new Set<string>();
    const ordered: Cand[] = [];
    for (const c of all) {
      if (ordered.length >= max) break;
      if (c.fact.includes("<") || c.fact.includes(">")) continue;
      if (CRED_URL_RE.test(c.fact) || hasSecretQueryParam(c.fact)) continue;
      if (scrubValueWithFlag(c.fact).matchedSecretValue) continue;
      if (containsLoadedSecret(c.fact)) continue;
      if (seen.has(c.fact)) continue;
      seen.add(c.fact);
      ordered.push(c);
    }
    return ordered.map((c) => c.fact);
  }
  const tokenSet = new Set<string>();
  const matches = hints.match(/[A-Za-z0-9_.\/-]+/g);
  if (matches) {
    for (const t of matches) {
      tokenSet.add(t);
      const stripped = t.replace(/\.+$/, "");
      if (stripped.length > 0 && stripped !== t) tokenSet.add(stripped);
    }
  }
  const hinted: Cand[] = [];
  const rest: Cand[] = [];
  const seen = new Set<string>();
  for (const c of all) {
    const isH = c.key !== undefined && c.key.length >= 3 && tokenSet.has(c.key);
    if (isH) {
      if (hinted.length >= max) break;
    } else {
      if (rest.length >= max) continue;
    }
    if (c.fact.includes("<") || c.fact.includes(">")) continue;
    if (CRED_URL_RE.test(c.fact) || hasSecretQueryParam(c.fact)) continue;
    if (scrubValueWithFlag(c.fact).matchedSecretValue) continue;
    if (containsLoadedSecret(c.fact)) continue;
    if (seen.has(c.fact)) continue;
    seen.add(c.fact);
    if (isH) {
      hinted.push(c);
      if (hinted.length >= max) break;
    } else {
      rest.push(c);
    }
  }
  const chosen = [...hinted.slice(0, max), ...rest.slice(0, max - Math.min(hinted.length, max))];
  chosen.sort((a, b) => a.pos - b.pos);
  return chosen.map((c) => c.fact);
}

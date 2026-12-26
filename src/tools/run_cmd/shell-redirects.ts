import { POSIX_SHELLS } from "./keystore-unwrap.ts";
import { exeBaseOf } from "./table.ts";

export type ShellKind = "posix" | "cmd" | "powershell" | "other";

const NO_FILE = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "nul", "$null"]);

function unescapePosixWord(word: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < word.length; i++) {
    const c = word[i]!;
    if (quote === "'") {
      if (c === "'") quote = "";
      else out += c;
      continue;
    }
    if (quote === '"') {
      if (c === "\\" && i + 1 < word.length && ['"', "\\", "$", "`"].includes(word[i + 1]!)) {
        out += word[++i]!;
      } else if (c === '"') {
        quote = "";
      } else {
        out += c;
      }
      continue;
    }
    if (c === "\\" && i + 1 < word.length) {
      out += word[++i]!;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else {
      out += c;
    }
  }
  return out;
}

function formatTargetWord(word: string, shell: ShellKind): string {
  if (shell !== "posix") return word;
  const unescaped = unescapePosixWord(word);
  if (unescaped === "") return '""';
  if (!unescaped.includes("'")) return `'${unescaped}'`;
  return `"${unescaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function wordAt(text: string, from: number, shell: ShellKind): { word: string; end: number } {
  let i = from;
  while (text[i] === " " || text[i] === "\t") i++;
  const start = i;
  let quote = "";
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== "") {
      if (c === "\\" && quote === '"' && i + 1 < text.length) i++;
      else if (c === quote) quote = "";
    } else if (shell === "posix" && c === "\\" && i + 1 < text.length) {
      i++;
    } else if (c === "'" || c === '"') quote = c;
    else if (/[\s;|&<>()]/.test(c) || (shell === "powershell" && (c === "{" || c === "}"))) break;
  }
  return { word: text.slice(start, i), end: i };
}

function headerRunsShell(headerLine: string): boolean {
  for (const raw of headerLine.split(/[\s;|&(){}<>]+/)) {
    if (!raw) continue;
    const tok = unescapePosixWord(raw);
    if (tok !== "" && POSIX_SHELLS.has(exeBaseOf(tok))) return true;
  }
  return false;
}

function findHeredocEnd(
  script: string,
  from: number,
  delim: string,
  stripTabs: boolean,
): { lineStart: number; lineEnd: number } | null {
  let i = from;
  while (i < script.length) {
    const lineStart = i;
    let end = i;
    while (end < script.length && script[end] !== "\n" && script[end] !== "\r") end++;
    const line = script.slice(lineStart, end);
    const cmp = stripTabs ? line.replace(/^\t+/, "") : line;
    i = end;
    if (script[i] === "\r" && script[i + 1] === "\n") i += 2;
    else if (script[i] === "\n" || script[i] === "\r") i += 1;
    if (cmp === delim) return { lineStart, lineEnd: i };
  }
  return null;
}

function processHeredocs(
  script: string,
  from: number,
  docs: readonly { delim: string; stripTabs: boolean }[],
  keepBody: boolean,
  dropped?: string[],
): { script: string; next: number } {
  let src = script;
  let cursor = from;
  for (const doc of docs) {
    const found = findHeredocEnd(src, cursor, doc.delim, doc.stripTabs);
    if (found === null) continue;
    if (keepBody) {
      src = src.slice(0, found.lineStart) + src.slice(found.lineEnd);
    } else {
      dropped?.push(src.slice(cursor, found.lineEnd));
      cursor = found.lineEnd;
    }
  }
  return { script: src, next: cursor };
}

function appendSep(out: string, script: string, i: number, shell: ShellKind): string {
  if (out.trim() === "" || /[;|&(]\s*$/.test(out)) return out + " ";
  const tail = script.slice(i + 1);
  const more = shell === "powershell" ? /[^\s;|&})]/.test(tail) : /[^\s;|&)]/.test(tail);
  return out + (more ? " ; " : " ");
}

function looksLikeArithStart(script: string, i: number): boolean {
  if (script[i] === "$" && script[i + 1] === "(" && script[i + 2] === "(") return true;
  if (script[i] !== "(" || script[i + 1] !== "(") return false;
  if (i > 0 && !/[\s;|&({]/.test(script[i - 1]!)) return false;
  let depth = 2;
  for (let j = i + 2; j < script.length; j++) {
    const ch = script[j]!;
    if (ch === ";" || ch === "\n" || ch === "\r") return false;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return script[j - 1] === ")";
    }
  }
  return false;
}

export function redirectsAsTee(script: string, shell: ShellKind = "posix", dropped?: string[]): string {
  let src = script;
  let out = "";
  let quote = "";
  let headerLine = "";
  let arithDepth = 0;
  let curWord = "";
  let inWinDriveWord = false;
  const pendingHeredocs: { delim: string; stripTabs: boolean }[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote !== "") {
      out += c;
      headerLine += c;
      curWord += c;
      if (c === "\\" && quote === '"' && i + 1 < src.length) {
        const next = src[++i]!;
        out += next;
        headerLine += next;
        curWord += next;
      } else if (c === quote) quote = "";
      continue;
    }
    if (shell === "posix" && c === "\\" && i + 1 < src.length) {
      const next = src[i + 1]!;
      if (/^[A-Za-z]:$/.test(curWord)) inWinDriveWord = true;
      out += !inWinDriveWord && /[A-Za-z0-9._~\/+-]/.test(next) ? next : c + next;
      headerLine += c + next;
      curWord += c + next;
      i++;
      continue;
    }
    if (/[\s;|&(){}<>]/.test(c)) {
      curWord = "";
      inWinDriveWord = false;
    } else {
      curWord += c;
    }
    if ((shell === "posix" || shell === "powershell") && c === "#") {
      if (i === 0 || /[\s;|&(){}<>]/.test(src[i - 1]!)) {
        while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
        continue;
      }
    }
    if (c === "'" || c === '"') {
      quote = c;
      out += c;
      headerLine += c;
      continue;
    }
    if (shell === "posix") {
      if (arithDepth > 0) {
        if (c === "(") arithDepth++;
        else if (c === ")") arithDepth--;
        if (c !== "\n" && c !== "\r") {
          out += c;
          headerLine += c;
          continue;
        }
      } else if (looksLikeArithStart(src, i)) {
        if (c === "$") {
          out += "$((";
          headerLine += "$((";
          i += 2;
        } else {
          out += "((";
          headerLine += "((";
          i += 1;
        }
        arithDepth = 2;
        continue;
      }
    }
    if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      if (pendingHeredocs.length > 0) {
        const docs = pendingHeredocs.splice(0);
        const keepBody = headerRunsShell(headerLine);
        headerLine = "";
        const res = processHeredocs(src, i + 1, docs, keepBody, dropped);
        src = res.script;
        out = appendSep(out, src, res.next - 1, shell);
        i = res.next - 1;
        continue;
      }
      headerLine = "";
      out = appendSep(out, src, i, shell);
      continue;
    }
    if (shell === "powershell") {
      if (c === "{" || c === "}") {
        out = appendSep(out, src, i, shell);
        continue;
      }
      if (c === "&" && src[i + 1] !== "&" && src[i - 1] !== ">" && src[i - 1] !== "<") {
        out += " ";
        continue;
      }
    }
    if (c === "<") {
      if (shell === "posix" && src[i + 1] === "<" && src[i + 2] !== "<") {
        const stripTabs = src[i + 2] === "-";
        const { word, end } = wordAt(src, i + (stripTabs ? 3 : 2), shell);
        const delim = unescapePosixWord(word);
        if (delim !== "") {
          pendingHeredocs.push({ delim, stripTabs });
          out += " ";
          headerLine += src.slice(i, end);
          i = end - 1;
          continue;
        }
      }
      out += " ";
      headerLine += c;
      continue;
    }
    if (c !== ">") {
      out += c;
      headerLine += c;
      continue;
    }
    out = out.replace(/(^|\s)(?:\d+|&|\*)$/, "$1");
    if (out.endsWith("&") && !out.endsWith("&&")) out = out.slice(0, -1);
    if (src[i + 1] === ">") i++;
    if (src[i + 1] === "|") i++;
    const dup = src[i + 1] === "&";
    const { word, end } = wordAt(src, i + (dup ? 2 : 1), shell);
    const bare = (shell === "posix" ? unescapePosixWord(word) : word.replace(/^["']|["']$/g, "")).toLowerCase();
    if (word !== "" && !(dup && /^(?:\d+-?|-)$/.test(bare)) && !NO_FILE.has(bare)) {
      const target = formatTargetWord(word, shell);
      out += `${out.trim() === "" || /[;|&(]\s*$/.test(out) ? "" : " |"} tee ${target} `;
    } else out += " ";
    headerLine += " " + word;
    i = end - 1;
  }
  return out;
}

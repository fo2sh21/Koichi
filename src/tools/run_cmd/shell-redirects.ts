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

function consumeHeredocs(script: string, from: number, docs: readonly { delim: string; stripTabs: boolean }[]): number {
  let i = from;
  for (const doc of docs) {
    while (i < script.length) {
      let end = i;
      while (end < script.length && script[end] !== "\n" && script[end] !== "\r") end++;
      const line = script.slice(i, end);
      const cmp = doc.stripTabs ? line.replace(/^\t+/, "") : line;
      i = end;
      if (script[i] === "\r" && script[i + 1] === "\n") i += 2;
      else if (script[i] === "\n" || script[i] === "\r") i += 1;
      if (cmp === doc.delim) break;
    }
  }
  return i;
}

function appendSep(out: string, script: string, i: number, shell: ShellKind): string {
  if (out.trim() === "" || /[;|&(]\s*$/.test(out)) return out + " ";
  const tail = script.slice(i + 1);
  const more = shell === "powershell" ? /[^\s;|&})]/.test(tail) : /[^\s;|&)]/.test(tail);
  return out + (more ? " ; " : " ");
}

export function redirectsAsTee(script: string, shell: ShellKind = "posix"): string {
  let out = "";
  let quote = "";
  const pendingHeredocs: { delim: string; stripTabs: boolean }[] = [];
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!;
    if (quote !== "") {
      out += c;
      if (c === "\\" && quote === '"' && i + 1 < script.length) out += script[++i]!;
      else if (c === quote) quote = "";
      continue;
    }
    if (shell === "posix" && c === "\\" && i + 1 < script.length) {
      const next = script[i + 1]!;
      out += /[A-Za-z0-9._~\/+-]/.test(next) ? next : c + next;
      i++;
      continue;
    }
    if ((shell === "posix" || shell === "powershell") && c === "#") {
      if (i === 0 || /[\s;|&(){}<>]/.test(script[i - 1]!)) {
        while (i + 1 < script.length && script[i + 1] !== "\n" && script[i + 1] !== "\r") i++;
        continue;
      }
    }
    if (c === "'" || c === '"') {
      quote = c;
      out += c;
      continue;
    }
    if (c === "\n" || c === "\r") {
      if (c === "\r" && script[i + 1] === "\n") i++;
      if (pendingHeredocs.length > 0) {
        const docs = pendingHeredocs.splice(0);
        const next = consumeHeredocs(script, i + 1, docs);
        out = appendSep(out, script, next - 1, shell);
        i = next - 1;
        continue;
      }
      out = appendSep(out, script, i, shell);
      continue;
    }
    if (shell === "powershell") {
      if (c === "{" || c === "}") {
        out = appendSep(out, script, i, shell);
        continue;
      }
      if (c === "&" && script[i + 1] !== "&" && script[i - 1] !== ">" && script[i - 1] !== "<") {
        out += " ";
        continue;
      }
    }
    if (c === "<") {
      if (shell === "posix" && script[i + 1] === "<" && script[i + 2] !== "<") {
        const stripTabs = script[i + 2] === "-";
        const { word, end } = wordAt(script, i + (stripTabs ? 3 : 2), shell);
        const delim = unescapePosixWord(word);
        if (delim !== "") {
          pendingHeredocs.push({ delim, stripTabs });
          out += " ";
          i = end - 1;
          continue;
        }
      }
      out += " ";
      continue;
    }
    if (c !== ">") {
      out += c;
      continue;
    }
    out = out.replace(/(^|\s)(?:\d+|&|\*)$/, "$1");
    if (out.endsWith("&") && !out.endsWith("&&")) out = out.slice(0, -1);
    if (script[i + 1] === ">") i++;
    if (script[i + 1] === "|") i++;
    const dup = script[i + 1] === "&";
    const { word, end } = wordAt(script, i + (dup ? 2 : 1), shell);
    const bare = (shell === "posix" ? unescapePosixWord(word) : word.replace(/^["']|["']$/g, "")).toLowerCase();
    if (word !== "" && !(dup && /^(?:\d+-?|-)$/.test(bare)) && !NO_FILE.has(bare)) {
      const target = formatTargetWord(word, shell);
      out += `${out.trim() === "" || /[;|&(]\s*$/.test(out) ? "" : " |"} tee ${target} `;
    } else out += " ";
    i = end - 1;
  }
  return out;
}

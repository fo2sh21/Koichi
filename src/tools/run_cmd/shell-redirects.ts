const NO_FILE = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "nul", "$null"]);

function wordAt(text: string, from: number): { word: string; end: number } {
  let i = from;
  while (text[i] === " " || text[i] === "\t") i++;
  const start = i;
  let quote = "";
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== "") {
      if (c === quote) quote = "";
    } else if (c === "'" || c === '"') quote = c;
    else if (/[\s;|&<>()]/.test(c)) break;
  }
  return { word: text.slice(start, i), end: i };
}

export function redirectsAsTee(script: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!;
    if (quote !== "") {
      out += c;
      if (c === "\\" && quote === '"' && i + 1 < script.length) out += script[++i]!;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "\\" && i + 1 < script.length) {
      out += c + script[++i]!;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    if (c === "\n" || c === "\r") {
      out += out.trim() === "" || /[;|&]\s*$/.test(out) ? " " : " ; ";
      continue;
    }
    if (c === "<") {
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
    const { word, end } = wordAt(script, i + (dup ? 2 : 1));
    const bare = word.replace(/^["']|["']$/g, "").toLowerCase();
    if (word !== "" && !(dup && /^(?:\d+-?|-)$/.test(bare)) && !NO_FILE.has(bare)) {
      out += `${out.trim() === "" || /[;|&(]\s*$/.test(out) ? "" : " |"} tee ${word} `;
    } else out += " ";
    i = end - 1;
  }
  return out;
}

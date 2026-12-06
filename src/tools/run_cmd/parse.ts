import { unscrubHomeDir } from "../home-path.ts";

export type ChainOp = "|" | "&&" | "||" | ";";

export interface ParsedStage {
  argv: string[];
}

export interface ParsedChain {
  stages: ParsedStage[];
  ops: ChainOp[];
}

export type ParseResult = { ok: true; chain: ParsedChain } | { ok: false; opaque: true; reason: string };

const ENV_REF = /^%[A-Za-z0-9_]+%/;

export function parseCommand(text: string): ParseResult {
  const fail = (reason: string): ParseResult => ({ ok: false, opaque: true, reason });
  const stages: ParsedStage[] = [];
  const ops: ChainOp[] = [];
  let current: string[] = [];
  let word = "";
  let wordOpen = false;
  let single = false;
  let double = false;
  const pushWord = (): void => {
    if (wordOpen) {
      current.push(word);
      word = "";
      wordOpen = false;
    }
  };
  const pushStage = (): string | null => {
    pushWord();
    if (current.length === 0) return "empty stage";
    stages.push({ argv: current.map(unscrubHomeDir) });
    current = [];
    return null;
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (single) {
      if (c === "'") single = false;
      else word += c;
      i++;
      continue;
    }
    if (double) {
      if (c === '"') {
        double = false;
        i++;
        continue;
      }
      if (c === "\\" && (text[i + 1] === '"' || text[i + 1] === "\\")) {
        word += text[i + 1]!;
        i += 2;
        continue;
      }
      if (c === "`") return fail("backticks are not supported");
      if (c === "$") return fail("environment variable expansion is not supported");
      word += c;
      i++;
      continue;
    }
    if (c === "'") {
      single = true;
      wordOpen = true;
      i++;
      continue;
    }
    if (c === '"') {
      double = true;
      wordOpen = true;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\f" || c === "\v") {
      pushWord();
      i++;
      continue;
    }
    if (c === "\n" || c === "\r") return fail("newlines are not supported");
    if (c === "|") {
      if (text[i + 1] === "|") {
        const e = pushStage();
        if (e) return fail(e);
        ops.push("||");
        i += 2;
        continue;
      }
      const e = pushStage();
      if (e) return fail(e);
      ops.push("|");
      i++;
      continue;
    }
    if (c === "&") {
      if (text[i + 1] === "&") {
        const e = pushStage();
        if (e) return fail(e);
        ops.push("&&");
        i += 2;
        continue;
      }
      return fail("background execution (&) is not supported");
    }
    if (c === ";") {
      const e = pushStage();
      if (e) return fail(e);
      ops.push(";");
      i++;
      continue;
    }
    if (c === ">" || c === "<") return fail("redirection is not supported");
    if (c === "`") return fail("backticks are not supported");
    if (c === "$") return fail("environment variable expansion is not supported");
    if (c === "*" || c === "?" || c === "[") return fail("glob patterns are not supported");
    if (c === "%" && ENV_REF.test(text.slice(i))) {
      return fail("environment variable expansion is not supported");
    }
    word += c;
    wordOpen = true;
    i++;
  }
  if (single || double) return fail("unclosed quote");
  pushWord();
  if (current.length === 0) return fail(stages.length === 0 ? "empty command" : "empty stage");
  stages.push({ argv: current.map(unscrubHomeDir) });
  return { ok: true, chain: { stages, ops } };
}

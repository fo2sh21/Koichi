import { CERTUTIL_STORE_FLAGS, INLINE_CODE_NEEDLES, INLINE_SECURITY_SUBCOMMANDS } from "./keystore-tables.ts";

function isNodeLike(exe: string): boolean {
  return exe === "node" || exe === "bun" || exe === "deno";
}

function isPythonLike(exe: string): boolean {
  return exe === "python" || exe === "py" || exe === "pypy" || exe === "pypy3" || /^python3(\.\d+)?$/.test(exe);
}

export const NODE_LONG_VALUE_FLAGS = new Set([
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--preload",
  "--conditions",
  "--input-type",
  "--env-file",
  "--env-file-if-exists",
  "--title",
  "--config",
  "--cwd",
  "--inspect-port",
  "--cpu-prof-dir",
  "--heap-prof-dir",
  "--diagnostic-dir",
  "--icu-data-dir",
  "--openssl-config",
  "--redirect-warnings",
  "--test-name-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-concurrency",
  "--watch-path",
  "--experimental-default-type",
]);

export const DENO_LONG_VALUE_FLAGS = new Set([
  "--config",
  "--import-map",
  "--lock",
  "--location",
  "--cert",
  "--v8-flags",
  "--seed",
  "--ext",
  "--output",
]);

interface ShortSpec {
  code: ReadonlySet<string>;
  value: ReadonlySet<string>;
  attached: ReadonlySet<string>;
  stop?: ReadonlySet<string>;
}

const chars = (s: string): ReadonlySet<string> => new Set(s.split(""));

const NODE_SHORT: ShortSpec = {
  code: chars("ep"),
  value: chars("rC"),
  attached: chars(""),
};
const BUN_SHORT: ShortSpec = {
  code: chars("ep"),
  value: chars("rC"),
  attached: chars(""),
};
const DENO_SHORT: ShortSpec = {
  code: chars(""),
  value: chars("c"),
  attached: chars(""),
};
const PYTHON_SHORT: ShortSpec = {
  code: chars("c"),
  value: chars("WX"),
  attached: chars(""),
  stop: chars("m"),
};
const RUBY_SHORT: ShortSpec = {
  code: chars("e"),
  value: chars("ICEr"),
  attached: chars("FKTWix"),
};
const PERL_SHORT: ShortSpec = {
  code: chars("eE"),
  value: chars("I"),
  attached: chars("CDFMdimx"),
};
const PHP_SHORT: ShortSpec = {
  code: chars("r"),
  value: chars("cdfzSt"),
  attached: chars(""),
};
const LUA_SHORT: ShortSpec = {
  code: chars("e"),
  value: chars("l"),
  attached: chars(""),
};
const OSASCRIPT_SHORT: ShortSpec = {
  code: chars("e"),
  value: chars("ls"),
  attached: chars(""),
};

function tailJoin(head: string, rest: readonly string[], i: number): string {
  const tail = rest.slice(i + 1).join(" ");
  if (head.length === 0) return tail;
  return tail.length > 0 ? `${head} ${tail}` : head;
}

interface ShortAction {
  code?: string;
  consumeNext?: boolean;
  stop?: boolean;
}

function scanShort(rest: readonly string[], i: number, spec: ShortSpec): ShortAction {
  const a = rest[i]!;
  if (a.length < 2 || !a.startsWith("-") || a.startsWith("--")) return {};
  for (let j = 1; j < a.length; j++) {
    const ch = a[j]!;
    if (spec.stop?.has(ch)) return { stop: true };
    if (spec.code.has(ch)) return { code: tailJoin(a.slice(j + 1), rest, i) };
    if (spec.attached.has(ch)) break;
    if (spec.value.has(ch)) {
      if (j === a.length - 1) return { consumeNext: true };
      break;
    }
  }
  return {};
}

export function inlineCodeNeedleHit(code: string): boolean {
  const text = code.toLowerCase();
  if (INLINE_CODE_NEEDLES.some((n) => text.includes(n))) return true;
  if (text.includes("security") && INLINE_SECURITY_SUBCOMMANDS.some((n) => text.includes(n))) return true;
  if (text.includes("certutil") && [...CERTUTIL_STORE_FLAGS].some((n) => text.includes(n))) return true;
  if (text.includes("cmdkey") && text.includes("list")) return true;
  return false;
}

function isHarmlessLongWord(exe: string, a: string): boolean {
  if (a === "-version" || a === "-help") return true;
  return (exe === "node" || exe === "bun") && a === "-check";
}

// `node -p -r ./x.js` runs the preload, so a dash word after -e/-p is scanned as a flag too.
export function isFlagWord(a: string | undefined): boolean {
  return a !== undefined && a.length > 1 && a.startsWith("-");
}

function nodeInlineCode(exe: string, rest: readonly string[]): string | null {
  const longValues = exe === "deno" ? DENO_LONG_VALUE_FLAGS : NODE_LONG_VALUE_FLAGS;
  const spec = exe === "bun" ? BUN_SHORT : exe === "deno" ? DENO_SHORT : NODE_SHORT;
  const parts: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--" || a === "-") break;
    if (a === "--eval" || a === "--print") {
      if (i + 1 < rest.length) parts.push(rest[i + 1]!);
      if (!isFlagWord(rest[i + 1])) i++;
      continue;
    }
    if (a.startsWith("--eval=")) {
      parts.push(a.slice("--eval=".length));
      continue;
    }
    if (a.startsWith("--print=")) {
      parts.push(a.slice("--print=".length));
      continue;
    }
    if (a.startsWith("--")) {
      if (!a.includes("=") && longValues.has(a)) i++;
      continue;
    }
    if (a.startsWith("-")) {
      if (isHarmlessLongWord(exe, a)) continue;
      if (exe !== "deno") {
        for (let j = 1; j < a.length; j++) {
          const ch = a[j]!;
          if (ch === "e" || ch === "p") {
            const tail = a.slice(j + 1);
            if (tail.length === 0 || [...tail].every((c) => spec.code.has(c))) {
              if (i + 1 < rest.length) parts.push(rest[i + 1]!);
              if (!isFlagWord(rest[i + 1])) i++;
            } else {
              parts.push(tail);
            }
            break;
          }
          if (ch === "r" || ch === "C") {
            if (j === a.length - 1) i++;
            break;
          }
        }
        continue;
      }
      const res = scanShort(rest, i, spec);
      if (res.stop) break;
      if (res.code !== undefined) parts.push(res.code);
      if (res.consumeNext) i++;
      continue;
    }
    if (exe === "deno" && a === "eval") {
      parts.push(rest.slice(i + 1).join(" "));
      break;
    }
    if ((exe === "bun" || exe === "deno") && a === "run") continue;
    // After a flag this parser does not know, the word may be that flag's value and not the script.
    const prev = rest[i - 1];
    if (prev !== undefined && prev.startsWith("-") && !prev.includes("=")) continue;
    break;
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

function scanFlagInterpreter(exe: string, rest: readonly string[], spec: ShortSpec): string | null {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--" || a === "-") return null;
    if (!a.startsWith("-")) return null;
    if (a === "--check-hash-based-pycs") {
      i++;
      continue;
    }
    if (a.startsWith("--") || isHarmlessLongWord(exe, a)) continue;
    const res = scanShort(rest, i, spec);
    if (res.stop) return null;
    if (res.code !== undefined) return res.code;
    if (res.consumeNext) i++;
  }
  return null;
}

function osascriptInlineCode(rest: readonly string[]): string | null {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--") return null;
    if (!a.startsWith("-")) return null;
    if (a.startsWith("--") || isHarmlessLongWord("osascript", a)) continue;
    const res = scanShort(rest, i, OSASCRIPT_SHORT);
    if (res.code !== undefined) return res.code;
    if (res.consumeNext) i++;
  }
  return null;
}

export function inlineCodeOf(exe: string, rest: readonly string[]): string | null {
  if (isNodeLike(exe)) return nodeInlineCode(exe, rest);
  if (isPythonLike(exe)) return scanFlagInterpreter(exe, rest, PYTHON_SHORT);
  if (exe === "ruby") return scanFlagInterpreter(exe, rest, RUBY_SHORT);
  if (exe === "perl") return scanFlagInterpreter(exe, rest, PERL_SHORT);
  if (exe === "php") return scanFlagInterpreter(exe, rest, PHP_SHORT);
  if (exe === "lua") return scanFlagInterpreter(exe, rest, LUA_SHORT);
  if (exe === "osascript") return osascriptInlineCode(rest);
  return null;
}

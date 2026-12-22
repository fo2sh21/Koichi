import { CERTUTIL_STORE_FLAGS, INLINE_CODE_NEEDLES, INLINE_SECURITY_SUBCOMMANDS } from "./keystore-tables.ts";

function isNodeLike(exe: string): boolean {
  return exe === "node" || exe === "bun" || exe === "deno";
}

function isPythonLike(exe: string): boolean {
  return exe === "python" || exe === "py" || /^python3(\.\d+)?$/.test(exe);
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

function tailJoin(head: string, rest: readonly string[], i: number): string {
  const tail = rest.slice(i + 1).join(" ");
  if (head.length === 0) return tail;
  return tail.length > 0 ? `${head} ${tail}` : head;
}

export function inlineCodeNeedleHit(code: string): boolean {
  const text = code.toLowerCase();
  if (INLINE_CODE_NEEDLES.some((n) => text.includes(n))) return true;
  if (text.includes("security") && INLINE_SECURITY_SUBCOMMANDS.some((n) => text.includes(n))) return true;
  if (text.includes("certutil") && [...CERTUTIL_STORE_FLAGS].some((n) => text.includes(n))) return true;
  if (text.includes("cmdkey") && text.includes("list")) return true;
  return false;
}

function nodeInlineCode(exe: string, rest: readonly string[]): string | null {
  const longValues = exe === "deno" ? DENO_LONG_VALUE_FLAGS : NODE_LONG_VALUE_FLAGS;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--" || a === "-") return null;
    if (a === "--eval" || a === "--print" || a === "-e" || a === "-p") return rest.slice(i + 1).join(" ");
    if (a.startsWith("--eval=")) return a.slice("--eval=".length);
    if (a.startsWith("--print=")) return a.slice("--print=".length);
    if (a.startsWith("--")) {
      if (!a.includes("=") && longValues.has(a)) i++;
      continue;
    }
    if (a.startsWith("-")) {
      if (exe === "deno") {
        for (let j = 1; j < a.length; j++) {
          if (a[j] === "c") {
            if (j === a.length - 1) i++;
            break;
          }
        }
        continue;
      }
      let consumedNext = false;
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (ch === "e" || ch === "p") return tailJoin(a.slice(j), rest, i);
        if (ch === "r" || ch === "C") {
          if (j === a.length - 1) consumedNext = true;
          break;
        }
      }
      if (consumedNext) i++;
      continue;
    }
    if (exe === "deno" && a === "eval") return rest.slice(i + 1).join(" ");
    if ((exe === "bun" || exe === "deno") && a === "run") continue;
    // After a flag this parser does not know, the word may be that flag's value and not the script.
    const prev = rest[i - 1];
    if (prev !== undefined && prev.startsWith("-") && !prev.includes("=")) continue;
    return null;
  }
  return null;
}

function pythonInlineCode(rest: readonly string[]): string | null {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--" || a === "-") return null;
    if (!a.startsWith("-")) return null;
    if (a.startsWith("--")) continue;
    let consumedNext = false;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j]!;
      if (ch === "c") return tailJoin(a.slice(j + 1), rest, i);
      if (ch === "m") return null;
      if (ch === "W" || ch === "X") {
        if (j === a.length - 1) consumedNext = true;
        break;
      }
    }
    if (consumedNext) i++;
  }
  return null;
}

function rubyInlineCode(rest: readonly string[]): string | null {
  const valueFlags = new Set(["I", "C", "E", "r"]);
  const attachedFlags = new Set(["F", "K", "T", "W", "i", "x"]);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--" || a === "-") return null;
    if (!a.startsWith("-")) return null;
    if (a.startsWith("--")) continue;
    let consumedNext = false;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j]!;
      if (ch === "e") return tailJoin(a.slice(j + 1), rest, i);
      if (attachedFlags.has(ch)) break;
      if (valueFlags.has(ch)) {
        if (j === a.length - 1) consumedNext = true;
        break;
      }
    }
    if (consumedNext) i++;
  }
  return null;
}

function perlInlineCode(rest: readonly string[]): string | null {
  const valueFlags = new Set(["I"]);
  const attachedFlags = new Set(["C", "D", "F", "M", "d", "i", "m", "x"]);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--" || a === "-") return null;
    if (!a.startsWith("-")) return null;
    if (a.startsWith("--")) continue;
    let consumedNext = false;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j]!;
      if (ch === "e" || ch === "E") return tailJoin(a.slice(j + 1), rest, i);
      if (ch === "0") {
        while (j + 1 < a.length && /[0-9]/.test(a[j + 1]!)) j++;
        continue;
      }
      if (attachedFlags.has(ch)) break;
      if (valueFlags.has(ch)) {
        if (j === a.length - 1) consumedNext = true;
        break;
      }
    }
    if (consumedNext) i++;
  }
  return null;
}

function phpInlineCode(rest: readonly string[]): string | null {
  const valueFlags = new Set(["-c", "-d", "-f", "-z", "-S", "-t"]);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--" || a === "-") return null;
    if (!a.startsWith("-")) return null;
    if (a === "-r") return rest.slice(i + 1).join(" ");
    if (a.startsWith("-r")) return tailJoin(a.slice(2), rest, i);
    if (a.startsWith("--")) continue;
    if (valueFlags.has(a)) {
      i++;
      continue;
    }
    if (a.length > 2 && valueFlags.has(a.slice(0, 2))) continue;
  }
  return null;
}

function luaInlineCode(rest: readonly string[]): string | null {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--" || a === "-") return null;
    if (!a.startsWith("-")) return null;
    if (a === "-e") return rest.slice(i + 1).join(" ");
    if (a.startsWith("-e")) return tailJoin(a.slice(2), rest, i);
    if (a === "-l") i++;
  }
  return null;
}

export function inlineCodeOf(exe: string, rest: readonly string[]): string | null {
  if (isNodeLike(exe)) return nodeInlineCode(exe, rest);
  if (isPythonLike(exe)) return pythonInlineCode(rest);
  if (exe === "ruby") return rubyInlineCode(rest);
  if (exe === "perl") return perlInlineCode(rest);
  if (exe === "php") return phpInlineCode(rest);
  if (exe === "lua") return luaInlineCode(rest);
  return null;
}

import { CERTUTIL_STORE_FLAGS, INLINE_CODE_NEEDLES, INLINE_SECURITY_SUBCOMMANDS } from "./keystore-tables.ts";

function isNodeLike(exe: string): boolean {
  return exe === "node" || exe === "bun" || exe === "deno";
}

function isPythonLike(exe: string): boolean {
  return exe === "python" || exe === "py" || /^python3(\.\d+)?$/.test(exe);
}

function attachedAfter(arg: string, short: string): string | null {
  if (arg.length <= 2 || arg[0] !== "-" || arg[1] !== short || arg[2] === "-") return null;
  return arg.slice(2);
}

function restJoined(head: string, rest: readonly string[], i: number): string {
  const tail = rest.slice(i + 1).join(" ");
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

export function inlineCodeOf(exe: string, rest: readonly string[]): string | null {
  if (isNodeLike(exe)) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "-e" || a === "--eval" || a === "-p") return rest.slice(i + 1).join(" ");
      if (a.startsWith("--eval=")) return a.slice("--eval=".length);
      const attached = attachedAfter(a, "e") ?? attachedAfter(a, "p");
      if (attached !== null) return restJoined(attached, rest, i);
    }
    if (exe === "deno" && rest[0] === "eval") return rest.slice(1).join(" ");
    return null;
  }
  if (isPythonLike(exe)) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "-c") return rest.slice(i + 1).join(" ");
      const attached = attachedAfter(a, "c");
      if (attached !== null) return restJoined(attached, rest, i);
    }
    return null;
  }
  return null;
}

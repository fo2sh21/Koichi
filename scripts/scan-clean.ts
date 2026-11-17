// Exceptions go in scripts/scan-exceptions.txt, one reviewed `<rel-path-prefix> # reason` per line.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";

const ROOT = join(import.meta.dir, "..");

const FORBIDDEN_NAMES = /(^\.env$|^\.env\.|_key|api_key|secret|token|passwd|\.pem$|\.key$)/i;
const FORBIDDEN_EXT = new Set([".db", ".sqlite", ".sqlite3", ".pt", ".bin", ".safetensors", ".gguf", ".onnx", ".pyc", ".lockb"]);
// \b on sk- is required: "ask-then-write" / "ask-1..." appear in fixtures. Local regexes (non-/g) on purpose.
const SECRET_VALUES = [
  /\bsk-[A-Za-z0-9_-]{8,}/,
  /hf_[A-Za-z0-9]{8,}/,
  /OPENCODE_GO_API_KEY\s*=\s*\S+/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abcdeoprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bxapp-\d-[A-Za-z0-9-]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
];
// Generic on purpose: no user names baked into the pattern list.
const LOCAL_PATHS = [/[A-Za-z]:\\{1,2}Users\\{1,2}[^\\\s"'`]+/i, /\/(?:home|Users)\/[a-z][\w.-]*\//, /[A-Za-z]:\\{1,2}(?:[^\\\s"'`]+\\{1,2})*local-model-agent\\{1,2}(?:dev|harness|brain|release)\b/i];
const TEXT_EXT = new Set([".ts", ".js", ".json", ".md", ".yml", ".yaml", ".toml", ".txt", ".sql", ".html", ".css", ".tsx", ".jsx", ".mjs", ".cjs", ".sh", ".ps1", ".cmd", ".bat"]);

// Comments only where they prevent a bug or a wrong decision: plan tags and banners never qualify.
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;
const COMMENT_TAGS = /#\d+[a-z]?\b|\bM\d\.\d|\bD\d{1,2}\b|\bdecisions? 20\d\d|\bdoc \d+|\bIssue\b|§|[=-]{5,}/;
const CODE_DIRS = ["src/", "scripts/", "tests/", "tests-node/"];

export function commentViolations(rel: string, text: string): string[] {
  if (!rel.endsWith(".ts") || !CODE_DIRS.some((d) => rel.startsWith(d))) return [];
  const out: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (COMMENT_LINE.test(line) && COMMENT_TAGS.test(line)) out.push(`${rel}:${i + 1}: comment carries a plan tag or banner`);
  });
  return out;
}

// Files whose job is to describe these patterns.
const SELF = new Set(["scripts/scan-clean.ts", "scripts/scan-exceptions.txt"]);

function loadExceptions(): string[] {
  try {
    return readFileSync(join(ROOT, "scripts", "scan-exceptions.txt"), "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.split("#")[0]!.trim().replace(/\/+$/, ""));
  } catch {
    return [];
  }
}

export function scan(files: string[], read: (rel: string) => string | null): string[] {
  const exc = loadExceptions();
  const bad: string[] = [];
  for (const rel of files) {
    if (SELF.has(rel) || exc.some((e) => rel === e || rel.startsWith(e + "/"))) continue;
    const name = rel.split("/").pop()!;
    const ext = extname(name).toLowerCase();
    if (FORBIDDEN_NAMES.test(name)) {
      bad.push(`${rel}: forbidden filename`);
      continue;
    }
    if (FORBIDDEN_EXT.has(ext)) {
      bad.push(`${rel}: forbidden artifact (${ext})`);
      continue;
    }
    // Extensionless files (e.g. content-addressed state manifests in fixtures) are scanned as text too.
    if (!TEXT_EXT.has(ext) && ext !== "" && name !== "bun.lock") continue;
    const text = read(rel);
    if (text === null) continue;
    bad.push(...commentViolations(rel, text));
    if (SECRET_VALUES.some((rx) => rx.test(text))) bad.push(`${rel}: possible secret value`);
    else if (LOCAL_PATHS.some((rx) => rx.test(text))) bad.push(`${rel}: machine-local path`);
  }
  return bad;
}

if (import.meta.main) {
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const bad = scan(files, (rel) => {
    const full = join(ROOT, rel);
    try {
      if (statSync(full).size >= 2_000_000) return null;
      return readFileSync(full, "utf8");
    } catch {
      return null;
    }
  });
  if (bad.length) {
    console.log("CLEAN-SCAN FAIL:");
    for (const b of bad) console.log("  ", b);
    process.exit(1);
  }
  console.log(`CLEAN-SCAN PASS (${files.length} files)`);
}

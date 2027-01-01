import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { envWithoutRoots } from "../../outside/inspect.ts";
import { containedIn, norm } from "../../tools/contracts.ts";
import { safeCanonicalAbs } from "../../tools/path-policy.ts";
import { childEnv } from "../../tools/run_cmd/env.ts";
import { FLOOR_DIRS } from "../listing.ts";
import { parseDiagnostic, type Diagnostic } from "./diff.ts";

export const ALLOWED_LSP_METHODS = Object.freeze([
  "initialize",
  "initialized",
  "textDocument/didOpen",
  "textDocument/didChange",
  "textDocument/didClose",
  "workspace/didChangeWatchedFiles",
  "textDocument/diagnostic",
  "$/cancelRequest",
  "shutdown",
  "exit",
] as const);

export type AllowedLspMethod = (typeof ALLOWED_LSP_METHODS)[number];
const ALLOWED_METHOD_SET: ReadonlySet<string> = new Set(ALLOWED_LSP_METHODS);

export const MAX_DIAGNOSTICS_PER_FILE = 2000;

export type DiagnosticQueryResult =
  | { status: "ok"; diagnostics: Diagnostic[] }
  | { status: "timeout" }
  | { status: "aborted" }
  | { status: "unavailable" };

export interface DocRecord {
  version: number;
  changeSeq: number;
  uri: string;
}

interface PushRecord {
  version: number | undefined;
  seq: number;
  diagnostics: Diagnostic[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertAllowedMethod(method: AllowedLspMethod): void {
  if (!ALLOWED_METHOD_SET.has(method)) {
    throw new Error(`disallowed LSP method: ${method}`);
  }
}

export function cleanLspEnv(
  projectRoot: string,
  source: Record<string, string | undefined>,
): Record<string, string> {
  const sanitized = envWithoutRoots(childEnv(projectRoot, source), [projectRoot]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(sanitized)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function canonicalRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

export function uriToAllowedFile(
  uri: string,
  rootReal: string,
  floor: (abs: string) => boolean,
  canonicalize: (abs: string) => string = safeCanonicalAbs,
): { rel: string; key: string } | null {
  if (typeof uri !== "string" || !/^file:/i.test(uri)) return null;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.protocol !== "file:") return null;
  const host = url.hostname;
  if (host !== "" && host.toLowerCase() !== "localhost") return null;
  if (url.pathname.startsWith("//") || url.pathname.startsWith("\\\\") || url.pathname.startsWith("/\\")) return null;
  let rawPath: string;
  try {
    rawPath = fileURLToPath(url);
  } catch {
    return null;
  }
  if (rawPath.startsWith("//") || rawPath.startsWith("\\\\")) return null;
  let absPath: string;
  try {
    absPath = resolve(rawPath);
  } catch {
    return null;
  }
  if (absPath.startsWith("//") || absPath.startsWith("\\\\")) return null;
  if (!containedIn(rootReal, absPath)) return null;
  const real = canonicalize(absPath);
  if (!containedIn(rootReal, real)) return null;
  const relRaw = relative(rootReal, real);
  if (relRaw === "" || relRaw.startsWith("..") || relRaw.includes(`..${sep}`)) return null;
  const parts = relRaw.split(sep);
  if (parts.some((p) => FLOOR_DIRS.has(p.toLowerCase()))) return null;
  if (floor(real) || floor(absPath)) return null;
  return {
    rel: parts.join("/"),
    key: norm(real),
  };
}

export function parseDiagnosticList(items: readonly unknown[], rel: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const item of items) {
    const parsed = parseDiagnostic(item, rel);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function serverRequestReply(id: number | string, method: string, params: unknown): Record<string, unknown> {
  if (method === "workspace/applyEdit") {
    return { id, result: { applied: false } };
  }
  if (method === "workspace/configuration") {
    const items = isRecord(params) && Array.isArray(params.items) ? params.items : [];
    return { id, result: items.map(() => null) };
  }
  return { id, error: { code: -32601, message: "Method not found" } };
}

export class DiagnosticStore {
  readonly docs = new Map<string, DocRecord>();
  private readonly pushes = new Map<string, PushRecord>();
  private readonly lastPull = new Map<string, Diagnostic[]>();
  private readonly waiters = new Set<() => void>();
  private seq = 0;

  open(key: string, uri: string): DocRecord {
    const doc: DocRecord = { version: 1, changeSeq: ++this.seq, uri };
    this.docs.set(key, doc);
    this.pushes.delete(key);
    this.lastPull.delete(key);
    return doc;
  }

  change(key: string, fallbackUri: string): DocRecord {
    const prev = this.docs.get(key);
    const doc: DocRecord = { version: (prev?.version ?? 0) + 1, changeSeq: ++this.seq, uri: prev?.uri ?? fallbackUri };
    this.docs.set(key, doc);
    this.lastPull.delete(key);
    return doc;
  }

  close(key: string): void {
    this.docs.delete(key);
    this.pushes.delete(key);
    this.lastPull.delete(key);
  }

  setPull(key: string, diagnostics: Diagnostic[]): void {
    this.lastPull.set(key, diagnostics);
  }

  getPull(key: string): Diagnostic[] | undefined {
    const cached = this.lastPull.get(key);
    return cached ? [...cached] : undefined;
  }

  currentSeq(): number {
    return this.seq;
  }

  latestPush(key: string): Diagnostic[] | undefined {
    const push = this.pushes.get(key);
    return push ? [...push.diagnostics] : undefined;
  }

  recordPush(key: string, version: number | undefined, diagnostics: Diagnostic[]): boolean {
    const doc = this.docs.get(key);
    // Ignore pushes explicitly tagged for a version older than what we sent.
    if (version !== undefined && doc !== undefined && version > doc.version) return false;
    if (version !== undefined && doc !== undefined && version < doc.version) return false;
    const prev = this.pushes.get(key);
    if (version !== undefined && prev?.version !== undefined && version < prev.version) return false;
    this.pushes.set(key, { version, seq: ++this.seq, diagnostics });
    this.wake();
    return true;
  }

  waitForPush(
    key: string,
    opts: {
      timeoutMs: number;
      signal?: AbortSignal;
      expectedVersion?: number;
      afterSeq?: number;
      allowCachedPush?: boolean;
      requireAfterSeq?: boolean;
    },
    isAlive: () => boolean,
  ): Promise<DiagnosticQueryResult> {
    const doc = this.docs.get(key);
    const expectedVersion = opts.expectedVersion ?? doc?.version;
    const afterSeq = opts.afterSeq ?? doc?.changeSeq ?? 0;
    const current = (): PushRecord | null => {
      const push = this.pushes.get(key);
      if (!push) return null;
      if (opts.requireAfterSeq) return push.seq > afterSeq ? push : null;
      if (push.version !== undefined) {
        if (expectedVersion !== undefined && push.version < expectedVersion) return null;
        if (!opts.allowCachedPush && expectedVersion === undefined && push.seq <= afterSeq) return null;
        return push;
      }
      return push.seq > afterSeq ? push : null;
    };
    const immediate = current();
    if (immediate) return Promise.resolve({ status: "ok", diagnostics: [...immediate.diagnostics] });
    return new Promise<DiagnosticQueryResult>((resolveDone) => {
      let settled = false;
      const finish = (outcome: DiagnosticQueryResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(check);
        opts.signal?.removeEventListener("abort", onAbort);
        resolveDone(outcome);
      };
      const check = (): void => {
        if (!isAlive()) return finish({ status: "unavailable" });
        const hit = current();
        if (hit) finish({ status: "ok", diagnostics: [...hit.diagnostics] });
      };
      const onAbort = (): void => finish({ status: "aborted" });
      const timer = setTimeout(() => finish({ status: "timeout" }), Math.max(0, Math.floor(opts.timeoutMs)));
      timer.unref?.();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(check);
      check();
    });
  }

  wake(): void {
    for (const check of [...this.waiters]) check();
  }
}

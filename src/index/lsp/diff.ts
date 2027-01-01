export type DiagnosticSeverity = "error" | "warning";

export interface Diagnostic {
  file: string;
  line: number;
  column: number;
  severity: DiagnosticSeverity;
  code?: string;
  source?: string;
  message: string;
}

export interface NewDiagnosticsResult {
  shown: Diagnostic[];
  more: number;
}

export const MAX_SHOWN_DIAGNOSTICS = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositionNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function normalizeDiagnosticFile(file: string): string {
  return file.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

function foldFile(file: string): string {
  const normalized = normalizeDiagnosticFile(file);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function parseDiagnostic(raw: unknown, file: string): Diagnostic | null {
  if (typeof file !== "string" || file.length === 0) return null;
  if (!isRecord(raw)) return null;
  const range = raw.range;
  if (!isRecord(range)) return null;
  const start = range.start;
  if (!isRecord(start)) return null;
  if (!isPositionNumber(start.line) || !isPositionNumber(start.character)) return null;
  let severity: DiagnosticSeverity;
  if (raw.severity === 1 || raw.severity === undefined || raw.severity === null) severity = "error";
  else if (raw.severity === 2) severity = "warning";
  else return null;
  if (typeof raw.message !== "string") return null;
  let code: string | undefined;
  if (raw.code !== undefined && raw.code !== null) {
    if (typeof raw.code === "string") code = raw.code.length > 0 ? raw.code : undefined;
    else if (typeof raw.code === "number" && Number.isFinite(raw.code)) code = String(raw.code);
  }
  let source: string | undefined;
  if (raw.source !== undefined && raw.source !== null) {
    if (typeof raw.source !== "string") return null;
    source = raw.source.length > 0 ? raw.source : undefined;
  }
  return {
    file: normalizeDiagnosticFile(file),
    line: start.line + 1,
    column: start.character + 1,
    severity,
    ...(code === undefined ? {} : { code }),
    ...(source === undefined ? {} : { source }),
    message: raw.message,
  };
}

function diagnosticKey(d: Diagnostic): string {
  return JSON.stringify([
    foldFile(d.file),
    d.severity,
    d.code ?? null,
    d.source ?? null,
    d.message.replace(/\r\n/g, "\n"),
  ]);
}

function compareDiagnostics(editedFile: string | undefined) {
  const edited = editedFile === undefined ? undefined : foldFile(editedFile);
  return (a: Diagnostic, b: Diagnostic): number => {
    const severityA = a.severity === "error" ? 0 : 1;
    const severityB = b.severity === "error" ? 0 : 1;
    if (severityA !== severityB) return severityA - severityB;
    if (edited !== undefined) {
      const editedA = foldFile(a.file) === edited ? 0 : 1;
      const editedB = foldFile(b.file) === edited ? 0 : 1;
      if (editedA !== editedB) return editedA - editedB;
    }
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    const fileA = foldFile(a.file);
    const fileB = foldFile(b.file);
    if (fileA !== fileB) return fileA < fileB ? -1 : 1;
    return 0;
  };
}

export function newDiagnostics(
  before: readonly Diagnostic[],
  after: readonly Diagnostic[],
  editedFile?: string,
): NewDiagnosticsResult {
  const remaining = new Map<string, number>();
  for (const d of before) {
    const key = diagnosticKey(d);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const added: Diagnostic[] = [];
  for (const d of after) {
    const key = diagnosticKey(d);
    const count = remaining.get(key) ?? 0;
    if (count > 0) {
      remaining.set(key, count - 1);
      continue;
    }
    added.push(d);
  }
  added.sort(compareDiagnostics(editedFile));
  return {
    shown: added.slice(0, MAX_SHOWN_DIAGNOSTICS),
    more: Math.max(0, added.length - MAX_SHOWN_DIAGNOSTICS),
  };
}

import { readBlob } from "../core/state-dir.ts";
import { diffTrees, type TreeChange } from "../core/store/diff.ts";
import { computeUnifiedHunks } from "../daemon/diff-unified.ts";

export interface PatchInput {
  rel: string;
  before: Buffer | null;
  after: Buffer | null;
}

export interface Skipped {
  path: string;
  reason: string;
}

export interface PatchResult {
  text: string;
  files: string[];
  notInPatch: Skipped[];
}

const UNSAFE_PATH = /[\x00-\x1f\x7f"\\]/;

function keepEolLines(buf: Buffer): string[] {
  const text = buf.toString("utf8");
  if (text.length === 0) return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

function renderLine(op: string, text: string): string {
  return text.endsWith("\n") ? `${op}${text}` : `${op}${text}\n\\ No newline at end of file\n`;
}

function isText(buf: Buffer): boolean {
  return !buf.includes(0) && Buffer.from(buf.toString("utf8"), "utf8").equals(buf);
}

function renderFile(f: PatchInput): string | null {
  const a = f.before === null ? [] : keepEolLines(f.before);
  const b = f.after === null ? [] : keepEolLines(f.after);
  const hunks =
    f.before === null
      ? b.length === 0
        ? []
        : [{ header: `@@ -0,0 +1,${b.length} @@`, lines: b.map((text) => ({ op: "+", text })) }]
      : f.after === null
        ? a.length === 0
          ? []
          : [{ header: `@@ -1,${a.length} +0,0 @@`, lines: a.map((text) => ({ op: "-", text })) }]
        : computeUnifiedHunks(a, b);
  if (hunks.length === 0 && f.before !== null && f.after !== null) return null;
  const head = [`diff --git a/${f.rel} b/${f.rel}`];
  if (f.before === null) head.push("new file mode 100644");
  else if (f.after === null) head.push("deleted file mode 100644");
  if (hunks.length > 0) head.push(f.before === null ? "--- /dev/null" : `--- a/${f.rel}`, f.after === null ? "+++ /dev/null" : `+++ b/${f.rel}`);
  let out = `${head.join("\n")}\n`;
  for (const h of hunks) {
    out += `${h.header}\n`;
    for (const l of h.lines) out += renderLine(l.op, l.text);
  }
  return out;
}

export function renderPatch(inputs: readonly PatchInput[]): PatchResult {
  const notInPatch: Skipped[] = [];
  const files: string[] = [];
  let text = "";
  for (const f of inputs) {
    if (UNSAFE_PATH.test(f.rel)) {
      notInPatch.push({ path: f.rel, reason: "path needs quoting" });
      continue;
    }
    if ((f.before !== null && !isText(f.before)) || (f.after !== null && !isText(f.after))) {
      notInPatch.push({ path: f.rel, reason: "binary" });
      continue;
    }
    const part = renderFile(f);
    if (part === null) continue;
    text += part;
    files.push(f.rel);
  }
  return { text, files, notInPatch };
}

export function changeInputs(
  stateDir: string,
  changes: readonly TreeChange[],
): { inputs: PatchInput[]; notStored: Skipped[] } {
  const inputs: PatchInput[] = [];
  const notStored: Skipped[] = [];
  for (const c of changes) {
    if (c.before?.kind === "s" || c.after?.kind === "s") {
      notStored.push({ path: c.rel, reason: "not stored in the checkpoint (too large or excluded)" });
      continue;
    }
    const read = (s: TreeChange["before"]): Buffer | null => (s === null || s.hash === null ? null : readBlob(stateDir, s.hash));
    inputs.push({ rel: c.rel, before: read(c.before), after: read(c.after) });
  }
  return { inputs, notStored };
}

export function treePatch(stateDir: string, aTree: string, bTree: string, only?: (rel: string) => boolean): PatchResult {
  const changes = diffTrees(stateDir, aTree, bTree).filter((c) => only === undefined || only(c.rel));
  const { inputs, notStored } = changeInputs(stateDir, changes);
  const r = renderPatch(inputs);
  return { ...r, notInPatch: [...notStored, ...r.notInPatch] };
}

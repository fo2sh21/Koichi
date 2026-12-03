export type TreeKind = "f" | "t" | "s" | "x";

export interface TreeEntry {
  kind: TreeKind;
  name: string;
  hash: string | null;
  size: number | null;
}

const HEX64 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;

export function validEntryName(name: string): boolean {
  if (name === "" || name === "." || name === "..") return false;
  return !/[/\\\x00\r\n]/.test(name);
}

function checkEntry(e: TreeEntry): void {
  if (e.kind !== "f" && e.kind !== "t" && e.kind !== "s" && e.kind !== "x") {
    throw new Error(`invalid tree entry kind: ${JSON.stringify(e.kind)}`);
  }
  if (!validEntryName(e.name)) {
    throw new Error(`invalid tree entry name: ${JSON.stringify(e.name)}`);
  }
  if (e.kind === "f") {
    if (e.hash === null || !HEX64.test(e.hash)) {
      throw new Error(`file entry requires a sha256 hash: ${JSON.stringify(e.name)}`);
    }
    if (e.size === null || !Number.isSafeInteger(e.size) || e.size < 0) {
      throw new Error(`file entry requires a non-negative size: ${JSON.stringify(e.name)}`);
    }
    return;
  }
  if (e.kind === "t") {
    if (e.hash === null || !HEX64.test(e.hash)) {
      throw new Error(`tree entry requires a sha256 hash: ${JSON.stringify(e.name)}`);
    }
    if (e.size !== null) {
      throw new Error(`tree entry must not carry a size: ${JSON.stringify(e.name)}`);
    }
    return;
  }
  if (e.hash !== null || e.size !== null) {
    throw new Error(`entry of kind ${e.kind} must not carry a hash or size: ${JSON.stringify(e.name)}`);
  }
}

export function encodeTree(entries: readonly TreeEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i - 1].name === sorted[i].name) {
      throw new Error(`duplicate tree entry name: ${JSON.stringify(sorted[i].name)}`);
    }
    checkEntry(sorted[i]);
  }
  const text = sorted
    .map((e) => `${e.kind} ${e.hash ?? "-"} ${e.size === null ? "-" : String(e.size)} ${e.name}`)
    .join("\n");
  return Buffer.from(text, "utf8");
}

export function parseTree(buf: Buffer): TreeEntry[] {
  if (buf.length === 0) return [];
  const lines = buf.toString("utf8").split("\n");
  const out: TreeEntry[] = [];
  for (const line of lines) {
    const s1 = line.indexOf(" ");
    const s2 = s1 < 0 ? -1 : line.indexOf(" ", s1 + 1);
    const s3 = s2 < 0 ? -1 : line.indexOf(" ", s2 + 1);
    if (s1 !== 1 || s2 < 0 || s3 < 0) {
      throw new Error(`malformed tree line: ${JSON.stringify(line)}`);
    }
    const kind = line[0];
    const hashField = line.slice(s1 + 1, s2);
    const sizeField = line.slice(s2 + 1, s3);
    const name = line.slice(s3 + 1);
    if (hashField === "" || sizeField === "" || name === "") {
      throw new Error(`malformed tree line: ${JSON.stringify(line)}`);
    }
    if (kind !== "f" && kind !== "t" && kind !== "s" && kind !== "x") {
      throw new Error(`malformed tree line: ${JSON.stringify(line)}`);
    }
    if (!validEntryName(name)) {
      throw new Error(`invalid tree entry name: ${JSON.stringify(name)}`);
    }
    if (kind === "f") {
      if (!HEX64.test(hashField)) {
        throw new Error(`file entry requires a sha256 hash: ${JSON.stringify(line)}`);
      }
      if (!DECIMAL.test(sizeField) || !Number.isSafeInteger(Number(sizeField))) {
        throw new Error(`file entry requires a decimal size: ${JSON.stringify(line)}`);
      }
      out.push({ kind, name, hash: hashField, size: Number(sizeField) });
    } else if (kind === "t") {
      if (!HEX64.test(hashField)) {
        throw new Error(`tree entry requires a sha256 hash: ${JSON.stringify(line)}`);
      }
      if (sizeField !== "-") {
        throw new Error(`tree entry must not carry a size: ${JSON.stringify(line)}`);
      }
      out.push({ kind, name, hash: hashField, size: null });
    } else {
      if (hashField !== "-" || sizeField !== "-") {
        throw new Error(`entry of kind ${kind} must not carry a hash or size: ${JSON.stringify(line)}`);
      }
      out.push({ kind, name, hash: null, size: null });
    }
  }
  for (let i = 1; i < out.length; i++) {
    if (out[i - 1].name >= out[i].name) {
      throw new Error(`tree entries are not strictly sorted: ${JSON.stringify(out[i].name)}`);
    }
  }
  return out;
}

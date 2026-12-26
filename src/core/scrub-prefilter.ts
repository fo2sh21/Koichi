const DIRECT_SEARCH_MAX = 32;
const PREFIX_CHARS = 4;

interface PrefixIndex {
  size: number;
  bits: Uint8Array;
  byKey: Map<number, string[]>;
}

const indexes = new WeakMap<ReadonlySet<string>, PrefixIndex>();

const slot = (key: number): number => Math.imul(key, 0x9e3779b1) >>> 16;

function indexOfSecrets(secrets: ReadonlySet<string>): PrefixIndex {
  const known = indexes.get(secrets);
  // The set only grows, so an equal size means equal contents.
  if (known?.size === secrets.size) return known;
  const index: PrefixIndex = { size: secrets.size, bits: new Uint8Array(65_536), byKey: new Map() };
  for (const secret of secrets) {
    let key = 0;
    for (let i = 0; i < PREFIX_CHARS; i++) key = (key << 8) ^ secret.charCodeAt(i);
    index.bits[slot(key)] = 1;
    const same = index.byKey.get(key);
    if (same) same.push(secret);
    else index.byKey.set(key, [secret]);
  }
  indexes.set(secrets, index);
  return index;
}

/** Every secret that occurs in the text, found in one pass. With few secrets, returns them all unchecked. */
export function secretsPossiblyIn(text: string, secrets: ReadonlySet<string>): Iterable<string> {
  if (secrets.size <= DIRECT_SEARCH_MAX) return secrets;
  const { bits, byKey } = indexOfSecrets(secrets);
  const found = new Set<string>();
  let key = 0;
  for (let i = 0; i < text.length; i++) {
    key = (key << 8) ^ text.charCodeAt(i);
    if (i < PREFIX_CHARS - 1 || bits[slot(key)] === 0) continue;
    for (const secret of byKey.get(key) ?? []) {
      if (!found.has(secret) && text.startsWith(secret, i - PREFIX_CHARS + 1)) found.add(secret);
    }
  }
  return found;
}

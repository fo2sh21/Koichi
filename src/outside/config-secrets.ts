function decoded(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

export function urlQuerySecretValues(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  if (parsed.search.length <= 1) return [];
  const out = new Set<string>();
  for (const part of parsed.search.slice(1).split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const raw = eq < 0 ? part : part.slice(eq + 1);
    if (!raw) continue;
    out.add(raw);
    const plain = decoded(raw.replace(/\+/g, " "));
    if (plain !== undefined) out.add(plain);
    if (raw.includes("+")) {
      const plusKept = decoded(raw);
      if (plusKept !== undefined) out.add(plusKept);
    }
  }
  return [...out];
}

export function urlFragmentSecretValues(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  const raw = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash;
  if (!raw) return [];
  const out = new Set<string>([raw]);
  const plain = decoded(raw);
  if (plain !== undefined) out.add(plain);
  return [...out];
}

export function urlSecretValues(url: string): string[] {
  return [...new Set([...urlQuerySecretValues(url), ...urlFragmentSecretValues(url)])];
}

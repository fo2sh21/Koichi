const MAX_DECODE_PASSES = 3;

function decoded(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

function decodedForms(value: string): string[] {
  const out: string[] = [];
  let current = value;
  for (let i = 0; i < MAX_DECODE_PASSES; i++) {
    const next = decoded(current);
    if (next === undefined || next === current) break;
    out.push(next);
    current = next;
  }
  return out;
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
    const spaced = raw.replace(/\+/g, " ");
    if (spaced !== raw) out.add(spaced);
    for (const form of decodedForms(spaced)) out.add(form);
    if (raw.includes("+")) {
      for (const form of decodedForms(raw)) out.add(form);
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
  for (const form of decodedForms(raw)) out.add(form);
  return [...out];
}

export function urlSecretValues(url: string): string[] {
  return [...new Set([...urlQuerySecretValues(url), ...urlFragmentSecretValues(url)])];
}

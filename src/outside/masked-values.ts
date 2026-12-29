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

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const NON_SECRET_HEADER = /^(?:accept.*|content-type|content-language|cache-control|user-agent|prefer|mcp-.*)$/i;

function basicSecretParts(rest: string): string[] {
  if (!BASE64.test(rest) || rest.length % 4 === 1) return [];
  const decoded = Buffer.from(rest, "base64").toString("utf8");
  if (!decoded || CONTROL_CHARS.test(decoded)) return [];
  const colon = decoded.indexOf(":");
  if (colon < 0) return [];
  const user = decoded.slice(0, colon);
  const password = decoded.slice(colon + 1);
  const parts = [decoded];
  if (password.length > 0) parts.push(password);
  else if (user.length > 0) parts.push(user);
  return parts;
}

function pairValues(value: string, isCookie: boolean): string[] | null {
  const segments = value
    .split(/[;,]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;
  const out: string[] = [];
  for (const segment of segments) {
    const eq = segment.indexOf("=");
    if (eq <= 0) {
      if (isCookie) continue;
      return null;
    }
    const name = segment.slice(0, eq).trim();
    if (!name || /\s/.test(name)) {
      if (isCookie) continue;
      return null;
    }
    const rawValue = segment.slice(eq + 1).trim();
    const valuePart = /^"(.*)"$/.exec(rawValue)?.[1] ?? rawValue;
    if (valuePart.length > 0) out.push(valuePart);
  }
  return out.length > 0 ? out : null;
}

export function headerSecretParts(value: string, headerName = ""): string[] {
  const lowerName = headerName.trim().toLowerCase();
  if (lowerName && NON_SECRET_HEADER.test(lowerName)) return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  const parts: string[] = [];
  const match = /^([A-Za-z][\w-]*)\s+(\S.*)$/.exec(trimmed);
  if (match) {
    const rest = match[2]!.trim();
    if (rest) {
      parts.push(rest);
      if (match[1]!.toLowerCase() === "basic") parts.push(...basicSecretParts(rest));
    }
  }
  const pairs = pairValues(trimmed, lowerName === "cookie");
  if (pairs) parts.push(...pairs);
  return [...new Set(parts)];
}

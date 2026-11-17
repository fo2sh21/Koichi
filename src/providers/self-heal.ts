import type { HealCause } from "./types.ts";

type Body = Record<string, unknown>;

interface HealRule {
  cause: HealCause;
  applies: (errorText: string, body: Body) => boolean;
  fix: (body: Body) => Body;
}

const REJECTS = /unsupported|not supported|unrecognized|unknown|extra (?:inputs|fields)|not permitted|not allowed|invalid/i;

function rename(body: Body, from: string, to: string): Body {
  if (!(from in body)) return body;
  const { [from]: value, ...rest } = body;
  return { ...rest, [to]: value };
}

function drop(body: Body, key: string): Body {
  if (!(key in body)) return body;
  const { [key]: _drop, ...rest } = body;
  return rest;
}

const RULES: readonly HealRule[] = [
  {
    cause: "max_tokens_field",
    applies: (t, b) =>
      ("max_tokens" in b ? /\bmax_tokens\b/.test(t) : "max_completion_tokens" in b && /\bmax_completion_tokens\b/.test(t)) && REJECTS.test(t),
    fix: (b) => ("max_tokens" in b ? rename(b, "max_tokens", "max_completion_tokens") : rename(b, "max_completion_tokens", "max_tokens")),
  },
  {
    cause: "reasoning_effort",
    applies: (t, b) => "reasoning_effort" in b && /\breasoning_effort\b/.test(t),
    fix: (b) => drop(b, "reasoning_effort"),
  },
  {
    cause: "stream_options",
    applies: (t, b) => "stream_options" in b && /\bstream_options\b/.test(t),
    fix: (b) => drop(b, "stream_options"),
  },
];

export function applyHeals(body: Body, healed: readonly HealCause[]): Body {
  let out = body;
  for (const rule of RULES) if (healed.includes(rule.cause)) out = rule.fix(out);
  return out;
}

export function findHeal(errorText: string, body: Body, healed: readonly HealCause[]): HealCause | undefined {
  return RULES.find((r) => !healed.includes(r.cause) && r.applies(errorText, body))?.cause;
}

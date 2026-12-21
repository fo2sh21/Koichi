export interface GovernorSettings {
  effectiveWindow?: number;
  softWindow?: number;
  reminderTokens?: number;
  soonFraction?: number;
  nowFraction?: number;
}

export interface GovernorConfig {
  effectiveWindow?: number;
  reminderTokens: number;
  soonTokens?: number;
  nowTokens?: number;
}

export type GovernorLevel = 0 | 1 | 2 | 3;
export type GovernorAction = "remind" | "compact_soon" | "compact_now";

export const GOVERNOR_DEFAULTS = { reminderTokens: 200_000, soonFraction: 0.45, nowFraction: 0.85 } as const;
export const DEFAULT_SOFT_WINDOW = 200_000;
export const MIN_SOFT_WINDOW = 1000;

export function isValidSoftWindow(n: number): boolean {
  return Number.isSafeInteger(n) && n >= MIN_SOFT_WINDOW;
}

const ACTIONS: Record<1 | 2 | 3, GovernorAction> = { 1: "remind", 2: "compact_soon", 3: "compact_now" };

function invalid(name: string): never {
  throw new Error(`invalid governor setting: ${name}`);
}

const positiveInt = (n: number) => Number.isInteger(n) && n > 0;
const fraction = (n: number) => Number.isFinite(n) && n > 0 && n < 1;

export function resolveGovernor(s: GovernorSettings = {}): GovernorConfig {
  const reminderTokens = s.reminderTokens ?? GOVERNOR_DEFAULTS.reminderTokens;
  const soonFraction = s.soonFraction ?? GOVERNOR_DEFAULTS.soonFraction;
  const nowFraction = s.nowFraction ?? GOVERNOR_DEFAULTS.nowFraction;
  if (s.effectiveWindow !== undefined && !isValidSoftWindow(s.effectiveWindow)) invalid("effectiveWindow");
  if (s.softWindow !== undefined && !isValidSoftWindow(s.softWindow)) invalid("softWindow");
  if (!positiveInt(reminderTokens)) invalid("reminderTokens");
  if (!fraction(soonFraction)) invalid("soonFraction");
  if (!fraction(nowFraction)) invalid("nowFraction");
  if (soonFraction >= nowFraction) invalid("soonFraction");
  const w = governingWindow(s);
  if (w === undefined) return { reminderTokens };
  return { effectiveWindow: w, reminderTokens, soonTokens: Math.floor(w * soonFraction), nowTokens: Math.floor(w * nowFraction) };
}

export function governingWindow(s: GovernorSettings): number | undefined {
  const { effectiveWindow: real, softWindow: rawSoft } = s;
  const soft = rawSoft === undefined ? undefined : isValidSoftWindow(rawSoft) ? rawSoft : DEFAULT_SOFT_WINDOW;
  if (real === undefined) return soft;
  return soft === undefined ? real : Math.min(real, soft);
}

export function decideLevel(
  cfg: GovernorConfig,
  tokens: number,
  firedLevel: GovernorLevel,
): { level: GovernorLevel; fire: boolean; action?: GovernorAction } {
  if (!Number.isFinite(tokens) || tokens < 0) throw new Error(`invalid token count: ${tokens}`);
  let level: GovernorLevel = 0;
  if (cfg.nowTokens !== undefined && tokens >= cfg.nowTokens) level = 3;
  else if (cfg.soonTokens !== undefined && tokens >= cfg.soonTokens) level = 2;
  else if (tokens >= cfg.reminderTokens && (cfg.soonTokens === undefined || cfg.reminderTokens < cfg.soonTokens)) level = 1;
  const fire = level > firedLevel;
  return fire && level > 0 ? { level, fire, action: ACTIONS[level as 1 | 2 | 3] } : { level, fire: false };
}

export const TIGHT_FRACTION = 0.8;

export function isWindowTight(cfg: GovernorConfig, tokensAfterCompaction: number): boolean {
  return cfg.soonTokens !== undefined && tokensAfterCompaction >= Math.floor(cfg.soonTokens * TIGHT_FRACTION);
}

// Compaction that leaves context this close to soonTokens frees too little; holding level 2 makes the next one wait for nowTokens.
export function levelAfterCompaction(cfg: GovernorConfig, tokens: number): GovernorLevel {
  const level = decideLevel(cfg, tokens, 0).level;
  return level < 2 && isWindowTight(cfg, tokens) ? 2 : level;
}

export function windowFromLimits(limit: { context: number; output?: number }, maxOutputTokens?: number): number {
  const reserve = Math.min(maxOutputTokens ?? limit.output ?? 0, Math.floor(limit.context / 4));
  return limit.context - reserve;
}

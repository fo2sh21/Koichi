export interface PriceFacts {
  contextTokens: number;
  nowMs: number;
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const WEEKDAY_SET = new Set<string>(WEEKDAYS);

const COMPARE_OPS: Record<string, (actual: number, target: number) => boolean> = {
  gt: (a, b) => a > b,
  gte: (a, b) => a >= b,
  lt: (a, b) => a < b,
  lte: (a, b) => a <= b,
  equals: (a, b) => a === b,
};

const HH_MM_RE = /^(\d{2}):(\d{2})$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-](\d{2}):?(\d{2})))?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validUtcDate(nowMs: number): Date | null {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return null;
  const date = new Date(nowMs);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseUtcHoursMinutes(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = HH_MM_RE.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function parseIsoDateMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = ISO_DATE_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  if (match[4] !== undefined) {
    const hours = Number(match[4]);
    const minutes = Number(match[5]);
    const seconds = match[6] !== undefined ? Number(match[6]) : 0;
    if (hours > 23 || minutes > 59 || seconds > 59) return null;
    if (match[8] !== undefined && (Number(match[8]) > 23 || Number(match[9]) > 59)) return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function evalCompareOps(ops: unknown, actual: number, parseTarget: (value: unknown) => number | null): boolean {
  if (!isRecord(ops)) return false;
  const keys = Object.keys(ops);
  if (keys.length === 0) return false;
  for (const key of keys) {
    const cmp = Object.hasOwn(COMPARE_OPS, key) ? COMPARE_OPS[key] : undefined;
    if (!cmp) return false;
    const target = parseTarget(ops[key]);
    if (target === null || !cmp(actual, target)) return false;
  }
  return true;
}

function evalUtcDays(ops: unknown, date: Date): boolean {
  if (!isRecord(ops)) return false;
  const keys = Object.keys(ops);
  if (keys.length === 0) return false;
  const day = WEEKDAYS[date.getUTCDay()]!;
  for (const key of keys) {
    const val = ops[key];
    if (key === "equals") {
      if (typeof val !== "string" || !WEEKDAY_SET.has(val) || day !== val) return false;
    } else if (key === "in") {
      if (!Array.isArray(val) || !val.every((d) => typeof d === "string" && WEEKDAY_SET.has(d)) || !val.includes(day)) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

export function evalWhen(when: unknown, facts: PriceFacts): boolean {
  if (!isRecord(when)) return false;
  for (const key of Object.keys(when)) {
    const val = when[key];
    if (key === "context") {
      if (typeof facts.contextTokens !== "number" || !Number.isFinite(facts.contextTokens)) return false;
      if (!evalCompareOps(val, facts.contextTokens, parseFiniteNumber)) return false;
    } else if (key === "utc_hours") {
      const date = validUtcDate(facts.nowMs);
      if (!date) return false;
      if (!evalCompareOps(val, date.getUTCHours() * 60 + date.getUTCMinutes(), parseUtcHoursMinutes)) return false;
    } else if (key === "utc_days") {
      const date = validUtcDate(facts.nowMs);
      if (!date || !evalUtcDays(val, date)) return false;
    } else if (key === "date") {
      const date = validUtcDate(facts.nowMs);
      if (!date || !evalCompareOps(val, facts.nowMs, parseIsoDateMs)) return false;
    } else if (key === "all") {
      if (!Array.isArray(val) || !val.every((item) => evalWhen(item, facts))) return false;
    } else if (key === "any") {
      if (!Array.isArray(val) || !val.some((item) => evalWhen(item, facts))) return false;
    } else if (key === "not") {
      if (!isRecord(val) || evalWhen(val, facts)) return false;
    } else {
      return false;
    }
  }
  return true;
}

import type { PermCategory } from "./categories.ts";

export type PermMode = "plan" | "build" | "smart" | "auto";

export type PermValue = "allow" | "ask" | "deny" | "review";

export type PermTable = Record<PermMode, Record<PermCategory, PermValue>>;

export interface PermDecide {
  value: PermValue;
  category: PermCategory;
}

const STRICTNESS: Record<PermValue, number> = {
  deny: 0,
  ask: 1,
  review: 2,
  allow: 3,
};

export function decide(mode: PermMode, categories: readonly PermCategory[], table: PermTable): PermDecide {
  let value: PermValue = "allow";
  let category: PermCategory = categories[0] ?? "readProject";
  for (const current of categories) {
    if (STRICTNESS[table[mode][current]] < STRICTNESS[value]) {
      value = table[mode][current];
      category = current;
    }
  }
  return { value, category };
}

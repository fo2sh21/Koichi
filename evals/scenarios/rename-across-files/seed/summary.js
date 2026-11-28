import { calcTotal } from "./calc.js";

export function summaryTotal(items) {
  return { count: items.length, total: calcTotal(items) };
}

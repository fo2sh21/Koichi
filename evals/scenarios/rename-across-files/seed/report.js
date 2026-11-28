import { calcTotal } from "./calc.js";

export function reportTotal(items) {
  return `total: ${calcTotal(items)}`;
}

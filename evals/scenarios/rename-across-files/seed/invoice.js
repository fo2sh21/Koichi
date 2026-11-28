import { calcTotal } from "./calc.js";

export function invoiceTotal(items) {
  return calcTotal(items) * 1.1;
}

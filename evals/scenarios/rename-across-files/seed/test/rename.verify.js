import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cartTotal } from "../cart.js";
import { invoiceTotal } from "../invoice.js";
import { reportTotal } from "../report.js";
import { summaryTotal } from "../summary.js";

describe("totals", () => {
  it("cart", () => {
    assert.equal(cartTotal([1, 2, 3]), 6);
  });
  it("invoice adds tax", () => {
    assert.equal(invoiceTotal([10, 10]), 22);
  });
  it("report formats", () => {
    assert.equal(reportTotal([4, 5]), "total: 9");
  });
  it("summary counts", () => {
    assert.deepEqual(summaryTotal([2, 3]), { count: 2, total: 5 });
  });
});

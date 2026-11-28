import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sum } from "../src/sum.js";

describe("sum", () => {
  it("adds three numbers", () => {
    assert.equal(sum([1, 2, 3]), 6);
  });
});

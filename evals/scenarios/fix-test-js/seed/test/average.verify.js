import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { average } from "../src/average.js";

describe("average", () => {
  it("averages even numbers", () => {
    assert.equal(average([2, 4, 6]), 4);
  });
  it("averages mixed numbers", () => {
    assert.equal(average([1, 2, 3, 4]), 2.5);
  });
});

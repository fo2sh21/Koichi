import { test } from "node:test";
import assert from "node:assert/strict";
import { SQLITE_CONTRACT } from "../tests/golden/sqlite-contract.ts";

for (const c of SQLITE_CONTRACT) test(`SqlDb contract (Node backend): ${c.name}`, () => c.run((a, e) => assert.deepEqual(a, e)));

import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readText } from "../util.ts";

const EXPECTED = [
  { name: "Alice", age: 30, city: "Berlin" },
  { name: "Doe, John", age: 45, city: "Paris" },
  { name: "Mei", age: 27, city: "Tokyo" },
  { name: "Raj", age: 34, city: "Mumbai" },
  { name: "Elena", age: 29, city: "Madrid" },
  { name: "Tom", age: 51, city: "London" },
  { name: "Aisha", age: 22, city: "Cairo" },
  { name: "Leo", age: 40, city: "Rome" },
];

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const raw = readText(join(ctx.dir, "people.json"));
  if (raw === null) return { pass: false, notes: ["people.json missing"] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { pass: false, notes: ["people.json is not valid JSON"] };
  }
  if (!Array.isArray(parsed)) return { pass: false, notes: ["people.json is not an array"] };
  if (parsed.length !== EXPECTED.length) {
    return { pass: false, notes: [`people.json has ${parsed.length} rows, expected ${EXPECTED.length}`] };
  }
  for (let i = 0; i < EXPECTED.length; i++) {
    const got = parsed[i] as Record<string, unknown>;
    const want = EXPECTED[i]!;
    const keys = Object.keys(got).sort();
    if (keys.join(",") !== "age,city,name") {
      notes.push(`row ${i} keys wrong: ${keys.join(",")}`);
      continue;
    }
    if (got["name"] !== want.name || got["city"] !== want.city) {
      notes.push(`row ${i} string fields wrong: ${JSON.stringify(got).slice(0, 120)}`);
    }
    if (typeof got["age"] !== "number" || got["age"] !== want.age) {
      notes.push(`row ${i} age wrong (want number ${want.age}): ${JSON.stringify(got["age"])}`);
    }
  }
  if (notes.length > 0) return { pass: false, notes };
  return { pass: true, notes: ["people.json matches all 8 rows with numeric age"] };
}

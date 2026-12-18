import { expect, test } from "bun:test";
import { SPILL_THRESHOLD, spill } from "../src/context/spill.ts";
import { foldListDir } from "../src/tools/list_dir.ts";
import { foldSearchCorpus } from "../src/tools/search_corpus.ts";

// dfed749d11552434-t1-fold-2: a search_corpus result of 8,075 chars on one JSON line reached the model as
// "[output spilled: 8075 chars, 1 lines; full text in blob ee43...; showing the first 1 lines ...]" plus ~500 chars;
// the model then tried read_file on ~\AppData\Local\Temp\koichi\de4329d1abb387b9\ee43... (denied 4221, path not found).
test("a compact JSON tool output over the spill threshold keeps more than one clipped line and omits unreadable blob refs", () => {
  const matches = Array.from({ length: 80 }, (_, i) => ({ path: `src/core/file${i}.ts`, line: i + 1, text: `import { recordToolReadSet } from "../tools/read-set.ts"; // ${i}` }));
  const text = JSON.stringify({ matches });
  expect(text.length).toBeGreaterThan(SPILL_THRESHOLD);
  const blobRef = "ee43d0aa5e57c696f62e93151dd9ae99d7df66cd7b40b0d3572e02037af08c53";
  const shown = spill(text, blobRef);
  const kept = matches.filter((m) => shown.includes(m.path)).length;
  expect(kept).toBeGreaterThanOrEqual(20);
  expect(shown).not.toContain(blobRef);
  expect(shown).toContain("output was truncated");
});

test("foldSearchCorpus and foldListDir reserve wrapper, usages, and note overhead within maxChars", () => {
  const matches = Array.from({ length: 80 }, (_, i) => ({ path: `src/core/file${i}.ts`, line: i + 1, text: `import { x } from "./y${i}.ts";` }));
  const foldedSearch = foldSearchCorpus({ usages: "u".repeat(1200), matches, truncated: false, engine: "rg" }, 8000);
  expect(JSON.stringify(foldedSearch).length).toBeLessThanOrEqual(8000);

  const entries = Array.from({ length: 200 }, (_, i) => ({ path: `tests/file_${i}.test.ts`, type: "file" as const, size: 100 + i }));
  const foldedDir = foldListDir({ entries, truncated: false }, 2000);
  expect(JSON.stringify(foldedDir).length).toBeLessThanOrEqual(2000);
});

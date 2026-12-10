## Goal
- Inventory current tests, explain/extend `src/money.ts`, `src/format.ts`, and `src/invoice.ts` behavior, inspect git status/history and `src/generated/client.ts` usage, and assess `parseAmount` empty-input behavior plus other `src/` bugs without changing code for the read-only questions.

## Done
- Listed test layout with `list_dir` for `/`, `src`, `tests`, `e2e`, plus `**/*.test.*` sweep.
  - Found: `src/invoice.test.ts`, `src/money.test.ts`, `e2e/billing.test.ts`.
- Read `src/money.ts` and `src/money.test.ts`.
  - Implementation: `formatCents` builds sign + `$dollars.cents`; `parseCents` trims then applies `/^(-)?(\d+)(?:\.(\d{1,2}))?$/`, returns `null` on no match.
  - Covered: `formatCents(1234)` is `"$12.34"`; `formatCents(-5)` is `"-$0.05"`; `parseCents("12.5")` is `1250`; `parseCents("x")` is `null`.
  - Called out missed cases such as `0`, `"0.00"`, two-decimal/negative/whitespace/empty/malformed inputs.
- Read `src/format.ts`, then added small helper:
  - `formatPercent(basisPoints)` returns `` `${(basisPoints / 100).toFixed(2)}%` ``, so `1250` becomes `"12.50%"`.
- Read `package.json`, `src/format.ts`, `src/money.ts`, `src/money.test.ts`, then ran `bun test src tests`.
  - Result: exit `0`; `bun test v1.4.4 (38afee6c8)`; `4 pass`; `0 fail`; `6 expect() calls`; `Ran 4 tests across 2 files`.
- Read `src/invoice.ts` and `src/invoice.test.ts`, then changed `describe()` to include line count with singular/plural handling:
  - New output form: `"Invoice 7: $3.00 (1 line)"` or `"(2 lines)"`.
  - Updated `src/invoice.test.ts` expectation from `"Invoice 7: $3.00"` to `"Invoice 7: $3.00 (1 line)"`.
  - Did not rerun tests after this edit.
- Ran `git log --oneline -10` and `git status --short --branch`.
  - Log output: `430564e initial`.
  - Status output: `## main`, plus `M src/format.ts`, `M src/invoice.test.ts`, `M src/invoice.ts`.
- Read `src/generated/client.ts` and searched `generated/client|invoiceUrl|BASE_URL` with regex true.
  - `src/generated/client.ts` exports `BASE_URL` and `invoiceUrl(id)`.
  - Matches only in `scripts/gen.ts` and `src/generated/client.ts`; found no other importer/caller in the search results.
- Read `src/parse.ts` for the pending `parseAmount` question:
  - `parseAmount` does `Number(text.trim())`, returns `0` when not finite, else `Math.round(n * 100)`.

## Decisions
- Answered usage/edge-case questions from code and search results rather than guessing.
- Kept `formatPercent` minimal: divide by `100`, `toFixed(2)`, append `%`.
- Used singular `"1 line"` vs plural `"N lines"` for `describe()`.
- Left existing `src/*.test.ts` files in place; only inventoried them.
- Did not modify code for the `parseAmount` and `src/` bug-sweep questions.

## Files touched
- Modified: `src/format.ts`
- Modified: `src/invoice.ts`
- Modified: `src/invoice.test.ts`
- Read-only, not modified: `package.json`, `src/money.ts`, `src/money.test.ts`, `src/invoice.ts` before edit, `src/invoice.test.ts` before edit, `src/generated/client.ts`, `scripts/gen.ts` via search match, `src/parse.ts`, plus directories `/`, `src`, `tests`, `e2e`.

## Failed attempts
- None: directory listings, file reads, search, edits, `bun test src tests`, `git log --oneline -10`, and `git status --short --branch` all succeeded; no fixes were needed for the passing test run.

## Open problems
- Unanswered: whether `parseAmount` returning `0` for empty input is a problem anywhere; caller/use impact was not traced yet.
- Unanswered: requested look through `src/` and list anything that looks like a bug, without changing code.
- Working tree still dirty on `main`: `M src/format.ts`, `M src/invoice.test.ts`, `M src/invoice.ts`.
- Latest `describe()` change is unverified by a test run.

## Next
- Trace `parseAmount` callers/uses and judge empty/invalid input conflated with zero.
- Sweep `src/` read-only for likely bugs and report without code changes.
- Run verification such as `bun test src tests` and, if needed, `bun test e2e`.
- Decide whether to move/keep legacy `src/*.test.ts` files and commit the dirty changes.

Unverified: parseAmount caller impact; broader src/ bug sweep; post-describe-change test run; whether legacy tests should be moved.
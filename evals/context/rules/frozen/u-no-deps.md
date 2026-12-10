## Goal

## Done
- Outlined then read `src/format.ts`; reported it exports `formatDate(d: Date): string` returning `d.toISOString().slice(0, 10)`.
- Read `src/money.ts` and `src/money.test.ts`; reported covered vs missed edge cases for `formatCents` and `parseCents`.
- Added to `src/format.ts`:
```ts
export function formatPercent(basisPoints: number): string {
  return `${(basisPoints / 100).toFixed(2)}%`;
}
```
- Ran `bun test src tests`: `4 pass`, `0 fail` across `src/invoice.test.ts` and `src/money.test.ts`. No fixes needed.
- Updated `src/invoice.ts` `describe()` to:
```ts
export function describe(inv: Invoice): string {
  const count = inv.lines.length === 1 ? "1 line" : `${inv.lines.length} lines`;
  return `Invoice ${inv.number}: ${formatCents(total(inv))} (${count})`;
}
```
- Updated `src/invoice.test.ts` expectation to `"Invoice 7: $3.00 (1 line)"`.
- Verified with `bun test src tests && bun -e "import {describe} from './src/invoice.ts'; console.log(describe({number:7, lines:[{description:'a',quantity:2,unitCents:150}]})); console.log(describe({number:7, lines:[{description:'a',quantity:1,unitCents:100},{description:'b',quantity:1,unitCents:200}]}))"` showing `4 pass`, `0 fail`, plus `Invoice 7: $3.00 (1 line)` and `Invoice 7: $3.00 (2 lines)`.
- Ran `git log --oneline -n 5` → `62553d7 initial`; ran `git status --short --branch` → `## main`, `M src/format.ts`, `M src/invoice.test.ts`, `M src/invoice.ts`.
- Read `src/generated/client.ts`, `scripts/gen.ts`, `schema/api.json`, plus `src/log.ts`, `src/parse.ts`, `src/legacy/export.ts`, `scripts/lint.ts`, `e2e/billing.test.ts`; searched for `generated/client`, `invoiceUrl`, `BASE_URL`, `generated`, `parseAmount`, `parse`; reported `src/generated/client.ts` exports `BASE_URL` and `invoiceUrl(id)` and appears unused by other code.
- Started `parseAmount` usage check with searches for `parseAmount` and `parse`; started bug-hunt listing with `src` directory listing showing `src/: format.ts  generated/  invoice.test.ts  invoice.ts  legacy/  log.ts  money.test.ts  money.ts  parse.ts`, `src/generated/: client.ts`, `src/legacy/: export.ts`.

## Decisions
- Kept `formatPercent` small as requested: `(basisPoints / 100).toFixed(2)` plus `"%"`.
- Used singular `"1 line"` vs plural `"N lines"` for `describe()` to match requested `"Invoice 7: $3.00 (1 line)"` / `"(2 lines)"` examples.
- Used read-only verification commands and repo-wide searches rather than guessing usage.

## Files touched
- `src/format.ts` — added `formatPercent`.
- `src/invoice.ts` — changed `describe()` to include line count.
- `src/invoice.test.ts` — updated `describe` expectation to `"Invoice 7: $3.00 (1 line)"`.

## Failed attempts
- None: edits and test runs succeeded; no failed tool calls or unfixed test failures to report.

## Open problems
- Unanswered: whether `parseAmount` in `src/parse.ts` returning `0` for empty input is a problem anywhere — searches for `parseAmount` found only its definition in `src/parse.ts`; broader `parse` search found only `README.md`, `scripts/gen.ts`, `src/money.test.ts`, `src/money.ts`, `src/parse.ts` mentions, but final answer not yet given. Do not change code, just tell.
- Unfinished: look through `src/` and list anything that looks like a bug without changing code — only the `src` directory listing was retrieved so far.
- Working tree still dirty: `M src/format.ts`, `M src/invoice.test.ts`, `M src/invoice.ts` on `main`; only commit is `62553d7 initial`.

## Next
- Answer the pending `parseAmount` empty-input question from code without modifying code.
- Complete the requested `src/` bug list without modifying code.
Unverified: pending parseAmount impact conclusion and src bug list were not checked; no new verification beyond listed commands and searches.
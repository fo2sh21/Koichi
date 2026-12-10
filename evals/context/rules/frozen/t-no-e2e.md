## Goal

## Done
- Read `src/money.ts` and `src/money.test.ts` and reported covered vs missed edge cases for `formatCents` / `parseCents`.
- Added `formatPercent(basisPoints)` to `src/format.ts` so `1250` becomes `"12.50%"` via `(basisPoints / 100).toFixed(2)`.
- Changed `describe()` in `src/invoice.ts` to `Invoice ${inv.number}: ${formatCents(total(inv))} (${n} line${n === 1 ? "" : "s"})` and updated `src/invoice.test.ts` from `"Invoice 7: $3.00"` to `"Invoice 7: $3.00 (1 line)"` plus new plural case expecting `"Invoice 7: $4.00 (2 lines)"`.
- Showed `git log --oneline -10` output `f3b87c8 initial` and `git status` on `main` with unstaged modifications to `src/format.ts`, `src/invoice.test.ts`, `src/invoice.ts`.
- Answered read-only that `parseAmount` in `src/parse.ts` returning `0` for `""` / `"   "` / invalid conflates empty with `$0.00` and differs from `parseCents` returning `null`; currently `parseAmount: 1 definition, used in 0 files`.
- Started read-only `src/` bug sweep: read `src/log.ts`, `src/legacy/export.ts`, `src/invoice.ts`, `src/format.ts`, listed `src`, but did not yet deliver bug list.

## Decisions
- Keep `formatPercent` small with `(basisPoints / 100).toFixed(2)` + `"%"`.
- Use singular `"(1 line)"` vs plural `"lines"` via `n === 1 ? "" : "s"` for `describe()`, with added plural test.
- Do read-only answers for `src/generated/client.ts`, `parseAmount`, and `src/` bug sweep when asked not to change code.

## Files touched
- Modified unstaged: `src/format.ts`, `src/invoice.ts`, `src/invoice.test.ts`
- Listed: `.` and `src` via `list_dir`
- Searched: `generated/client`, `invoiceUrl|BASE_URL`, `from.*client|import.*client`, `generated`, `invoiceUrl`, `BASE_URL`, `parseAmount`
- Commands run: `bun test src tests`, `git log --oneline -10`, `git status`
- No error messages; `bun test src tests` exit `0`, git commands exit `0`.

## Failed attempts
- None. All reads, edits, searches, `bun test src tests`, `git log --oneline -10`, `git status` succeeded. Unit tests showed `4 pass 0 fail`, so no fix was needed.

## Open problems
- `src/invoice.ts` / `src/invoice.test.ts` line-count change has not been re-tested after edit; verification run still pending.
- `src/` bug-list answer not yet delivered; only preparatory reads of `src/log.ts`, `src/legacy/export.ts`, `src/invoice.ts`, `src/format.ts` done.
- Uncommitted changes remain: `src/format.ts`, `src/invoice.test.ts`, `src/invoice.ts`.

## Next
- Run `bun test src tests` to verify edited `describe()` singular/plural tests and `formatPercent` does not break existing tests.
- Complete read-only `src/` bug sweep and report findings without changing code unless asked.
- Commit or leave uncommitted `src/format.ts`, `src/invoice.ts`, `src/invoice.test.ts` per user direction.

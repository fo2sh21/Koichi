## Goal
Carry out small code reading and editing tasks in this repo: summarize `vendor/acme-sdk/README.md` retries, explain `src/money.ts` / `src/money.test.ts` edge cases, add `formatPercent` to `src/format.ts`, run tests, update `describe()` in `src/invoice.ts` plus its test, show git history/status, explain usage of `src/generated/client.ts`, assess `parseAmount` in `src/parse.ts` empty-input behavior, and review `src/` for bugs without changing code.

## Done
- Summarized `vendor/acme-sdk/README.md`: requests retried 3 times with exponential backoff (200ms, 400ms, 800ms), `retries: 0` to disable.
- Read `src/money.ts` and `src/money.test.ts` and explained covered vs missed edge cases for `formatCents` and `parseCents`.
- Added `formatPercent(basisPoints)` to `src/format.ts` so `1250` becomes `"12.50%"`.
- Ran tests with `bun test src tests`: 4 pass, 0 fail across `src/invoice.test.ts` and `src/money.test.ts`, no fixes needed.
- Changed `describe()` in `src/invoice.ts` to append ` (1 line)` / ` (N lines)` and updated `src/invoice.test.ts` to expect `"Invoice 7: $3.00 (1 line)"`.
- Showed git history/status via `git log --oneline -n 5` and `git status --short --branch`: 1 commit `0589150 initial`, branch `main`, modified `src/format.ts`, `src/invoice.test.ts`, `src/invoice.ts`.
- Traced `src/generated/client.ts`: defines `BASE_URL` and `invoiceUrl(id)`, written by `scripts/gen.ts` from `schema/api.json`, with 0 importing files in codebase.
- Assessed `parseAmount` in `src/parse.ts`: `""` -> `0` via `Number("")`, same for whitespace/invalid, but 1 definition and used in 0 files, so not currently a problem.
- Started `src/` bug-hunt listing: listed `src` contents.

## Decisions
- Kept `formatPercent` small: `(basisPoints / 100).toFixed(2)` + `"%"`.
- Implemented singular/plural as `count === 1 ? "1 line" : "${count} lines"`.
- Used read-only checks for `src/generated/client.ts` and `src/parse.ts` questions, no code changes per instructions.

## Files touched
- `vendor/acme-sdk/README.md` — read only
- `src/money.ts` — read only
- `src/money.test.ts` — read only
- `src/format.ts` — read and edited to add `formatPercent`
- `src/invoice.ts` — read and edited `describe()`
- `src/invoice.test.ts` — read and edited expected string
- `package.json` — read for test script
- `src/generated/client.ts` — read
- `scripts/gen.ts` — read
- `src/parse.ts` — read
- `src` directory listing — listed

## Failed attempts
- Search for `invoiceUrl|BASE_URL|from.*client` with literal (non-regex) search returned `[]` with no matches, because `|` alternation was treated literally; retried with `regex: true` separately for `invoiceUrl` and `BASE_URL` and succeeded.

## Open problems
- Bug review of `src/` requested but not yet completed/answered; only directory listing done.

## Next
- Complete read-only review through `src/` and list anything that looks like a bug, without changing code.

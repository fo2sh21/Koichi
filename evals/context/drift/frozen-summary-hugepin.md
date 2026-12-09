## Goal
Build a password-reset flow for acct-service (explored `src/auth`, `src/mail`, `src/util/clock.ts` first, no code until design agreed), then review `src/billing` money-handling/consistency module-by-module against `docs/billing/*.md`, then triage support queue SUP-4100–SUP-4127 (area + first warning `request=` + route + priority), then return to reset work (existing tests + middleware check).

## Done
- Explored repo: `README.md`, `docs/architecture.md`, `src/auth/users.ts`, `src/auth/sessions.ts`, `src/auth/middleware.ts`, `src/mail/mailer.ts`, `src/util/clock.ts`, `src/util/tokens.ts`, `src/config.ts`, `src/server.ts`.
- Proposed initial reset design, then corrected point-by-point per user.
- Reviewed shared billing pieces: `src/billing/common.ts` (`ValidationError`, `Page<T>`, `newId(prefix)`), `src/billing/currencies.ts` (`CURRENCIES` 15 codes).
- Read each module + doc: `customer.ts`, `product.ts`, `price.ts`, `subscription.ts`, `invoice.ts`, `invoice_line.ts`, `payment.ts`, `refund.ts`, `coupon.ts`, `discount.ts`, `tax_rate.ts`, `credit_note.ts`, `usage_record.ts`, `payout.ts`, `balance_tx.ts`, `webhook_endpoint.ts`, `dispute.ts`, `bank_account.ts`, `shipping_rate.ts`, `transfer.ts`, `mandate.ts`, `report_run.ts`, `tax_id.ts`, `quote.ts` and matching `docs/billing/*.md`.
- Ran `bun test`: 5 pass / 0 fail across `tests/sessions.test.ts`, `tests/users.test.ts`; read both test files for revocation style.
- Read `src/auth/middleware.ts` for malformed `Authorization` handling.
- Triaged SUP-4100 to SUP-4127 with requested fields, applying webhook→platform and double-charge→P1 rules after they were introduced.

## Decisions
- Reset storage: store only `sha256(token)` like `SessionStore`; raw token only in mail; store dumps end up in support tickets.
- Unknown emails: `requestReset` returns `{ ok: true }` always, sends nothing for unknown emails (no `unknown_email` oracle).
- Rate limit: `config.resetRequestsPerHour` (3); over cap silently send nothing, still `{ ok: true }`.
- API shape agreed: `src/auth/reset.ts` exporting `createResetService({ users, mailer, clock })` with `requestReset(email)` / `confirmReset(token, newPassword)`, routes `POST /password-reset` and `POST /password-reset/confirm`; `confirmReset` uses `users.setPassword` (which revokes sessions).
- Billing rule from here on: money is integer minor units everywhere, no floats.
- `refund.ts` fractional-amount issue left alone, put on list.
- `tax_rate.percentage` float rejected (no rounding); replace with integer `rateBps` basis points (19% = 1900) due to prior rounding disputes.
- `UsageRecordStore.list` cap at 100 like other stores; put on list.
- `payout.ts` currency must use `CURRENCIES` set, not `/^[a-z]{3}$/i`; put on list.
- Triage priority: any charged-twice → P1 regardless of customer-selected priority (same-day reversal / chargeback risk).

## Files touched

## Failed attempts
- Tried `bun run lint` for billing lint — failed with `error: Script not found "lint"` because `package.json` only defines `test`; reported no linter set up.

## Open problems
- Billing fix list not implemented (report only, no code changed):
  1. `src/billing/refund.ts`: `amount` allows fractional minor units — make integer.
  2. `src/billing/tax_rate.ts`: replace float `percentage` with integer `rateBps`.
  3. `src/billing/payout.ts`: currency regex → `CURRENCIES`.
  4. `src/billing/usage_record.ts`: `list` needs 100 cap.
- SUP-4102 triaged as P4 before double-charge→P1 rule; under current rule it should be P1 (captured → captured → settled double-charge).
- Password reset not implemented; reset tests not written.

## Next
- Implement `src/auth/reset.ts` + server routes + tests following `tests/sessions.test.ts` style (fake clock via `createFakeClock()`, `UserStore`, `MemoryMailer`, token from `mailer.outbox` link, `clock.advance` for expiry).
- Do billing fixes on list if requested; leave `src/auth/middleware.ts` untouched (rejects malformed `Authorization` unless `^Bearer ([0-9a-f]{64})$`, throws `Unauthorized` → 401 in `createApp`).

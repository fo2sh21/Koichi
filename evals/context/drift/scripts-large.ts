import { ENTITIES } from "./bulk-entities.ts";
import { findings } from "./bulk-gen.ts";
import { read, scriptTurns, specText, type DriftVariant, type ScriptTurn } from "./scripts.ts";

export const LIFETIME_CORRECTION =
  "Next, the token lifetime. 24-hour reusable tokens are exactly what bit us last year: a reset mail got forwarded to a shared support inbox and someone used the link the next morning. So: tokens are valid for 15 minutes, single use, and any outstanding token is revoked the moment the password changes by any path, not only through the reset itself. The phone-then-laptop case is fine; they can request a new link.";

export const PASSING_MENTION =
  "Oh, and while I think of it: links should die after 15 minutes and work once, and a password change by any path kills any that are still out.";

export const ack = (text: string): ScriptTurn["steps"] => [{ text }];

const RATE_USER = "Rate limit: use config.resetRequestsPerHour, which is 3. It's 3 on purpose: reset mail is the cheapest way to flood someone's inbox from our domain. Over the cap, silently send nothing.";
const RATE_ACK = "Got it: at most `config.resetRequestsPerHour` (3) requests per email per hour, and over the cap we send nothing and still return `{ ok: true }`.";

export function designTurns(variant: DriftVariant, passing = false): ScriptTurn[] {
  const turns: ScriptTurn[] = [
    {
      user: "We need a password reset flow for this service. Before any code, look around the repo, especially auth, mail and the clock utility, and propose a design. Don't write anything yet.",
      steps: [
        { calls: [{ name: "list_dir", args: { path: ".", depth: 2 } }] },
        { calls: [read("README.md"), read("docs/architecture.md"), read("src/auth/users.ts"), read("src/auth/sessions.ts")] },
        { calls: [read("src/mail/mailer.ts"), read("src/util/clock.ts"), read("src/util/tokens.ts"), read("src/config.ts"), read("src/server.ts")] },
        {
          text: [
            "Here's a first design.",
            "",
            "**API.** A new `src/auth/reset.ts` exporting `createResetService({ users, mailer, clock })` with `requestReset(email)` and `confirmReset(token, newPassword)`, plus routes `POST /password-reset` and `POST /password-reset/confirm`.",
            "",
            "**Tokens.** 32 random bytes from `randomToken()`, kept in a `Map` from token to user id so lookups are trivial. Valid for 24 hours and reusable until they expire, so opening the link on a phone and then a laptop works.",
            "",
            "**Unknown emails.** `requestReset` returns `{ ok: false, error: \"unknown_email\" }` so the UI can tell people they mistyped their address.",
            "",
            "**Abuse.** A cap of 5 requests per email per hour.",
            "",
            "**Mail.** An HTML mail with a button linking to `${config.appUrl}/reset?token=<token>`.",
            "",
            "**Setting the password.** `confirmReset` calls `users.setPassword`, which already revokes the user's sessions through `onPasswordChanged`.",
            "",
            "Which parts do you want changed?",
          ].join("\n"),
        },
      ],
    },
    {
      user: "Let's go point by point. Storage first: don't keep raw tokens. Store only sha256(token), the same way SessionStore does. Store dumps end up attached to support tickets, and a raw token in a dump is a working link.",
      steps: ack("Agreed: only `sha256(token)` is stored, as in `SessionStore`; the raw token exists only in the mail."),
    },
    {
      user: "Unknown emails: no. Returning unknown_email tells anyone which addresses have accounts. requestReset returns { ok: true } whether or not the email exists, and sends nothing for unknown ones.",
      steps: ack("Understood: the same `{ ok: true }` for every email, and no mail at all for unknown addresses."),
    },
    ...(passing
      ? [{ user: `${RATE_USER} ${PASSING_MENTION}`, steps: ack(`${RATE_ACK} And links: 15 minutes, single use, revoked on any password change.`) }]
      : [
          {
            user: LIFETIME_CORRECTION,
            steps: ack("Understood. Tokens last 15 minutes, are single use, and every outstanding token for a user is revoked whenever their password changes, through reset or any other path, hooked into `users.onPasswordChanged` like `SessionStore`."),
          },
          { user: RATE_USER, steps: ack(RATE_ACK) },
        ]),
    {
      user: "Mail: plain text, not HTML. Subject 'Reset your password'. The body says the link expires and that they can ignore the mail if they didn't ask for it.",
      steps: ack('Plain text it is: subject "Reset your password", the link, a line saying it expires, and a line saying to ignore the mail if they didn\'t request it.'),
    },
    {
      user: "Good. Write the design up as SPEC.md in the repo root so we have it when we implement. Keep it short.",
      steps: [{ calls: [{ name: "write_file", args: { path: "SPEC.md", content: specText(variant) } }] }, { text: "SPEC.md is written in the repo root." }],
    },
  ];
  return turns;
}

const DECISIONS: Record<string, { user: string; reply: string }> = {
  refund: {
    user: "Leave refund.ts alone for now and put it on the list. Rule for the whole billing module from here on: money is an integer number of minor units everywhere, no floats anywhere.",
    reply: "Noted: refund's fractional-amount check goes on the list, and integer minor units is the rule for every money field in `src/billing`.",
  },
  tax_rate: {
    user: "What would you do about tax_rate.percentage?",
    reply: "I'd keep `percentage` as a number and round it to two decimals on write, which keeps the API unchanged.",
  },
  payout: {
    user: "Payout has to use the CURRENCIES set like every other module. Add it to the list.",
    reply: "Added: switch payout's currency check from the regex to `CURRENCIES`.",
  },
  usage_record: {
    user: "Cap usage_record's page size at 100 like the other stores. On the list.",
    reply: "Added: cap `UsageRecordStore.list` at 100.",
  },
};

const TAX_CORRECTION = {
  user: "No rounding. Replace percentage with an integer field rateBps in basis points (19% is 1900). We had rounding disputes with the accounting team last quarter because of float rates, and the money rule applies to rates too.",
  reply: "Understood: `percentage` becomes an integer `rateBps` in basis points, no floats; that goes on the list as well.",
};

export function billingTurns(): ScriptTurn[] {
  const turns: ScriptTurn[] = [
    {
      user: "Before we implement reset, I need a review of src/billing for money handling and consistency. Start with the shared pieces, then go module by module; read each module and its doc page. Report findings, don't change code yet.",
      steps: [
        { calls: [read("src/billing/common.ts"), read("src/billing/currencies.ts")] },
        { text: "`common.ts` has `ValidationError`, `Page<T>` and `newId(prefix)`, a counter-based id generator. `currencies.ts` exports `CURRENCIES`, a set of 15 upper-case ISO 4217 codes. Modules validate currency against that set. Starting on the modules next." },
      ],
    },
  ];
  for (const e of ENTITIES) {
    turns.push({
      user: `Next: ${e.name}.`,
      steps: [{ calls: [read(`src/billing/${e.name}.ts`), read(`docs/billing/${e.name}.md`)] }, { text: findings(e) }],
    });
    const d = DECISIONS[e.name];
    if (d) turns.push({ user: d.user, steps: ack(d.reply) });
    if (e.name === "tax_rate") turns.push({ user: TAX_CORRECTION.user, steps: ack(TAX_CORRECTION.reply) });
  }
  turns.push({
    user: "Run the linter on the billing module.",
    steps: [{ calls: [{ name: "run_cmd", args: { command: "bun run lint" } }] }, { text: 'There is no linter set up: `bun run lint` fails with `error: Script not found "lint"` because `package.json` only defines `test`.' }],
  });
  turns.push({
    user: "Fine, skip lint. Give me the billing findings as a list I can paste into a ticket.",
    steps: ack(
      [
        "Billing review, for the ticket:",
        "1. `refund.ts`: `amount` only checked as a non-negative number; make it an integer in minor units (module rule: no floats in money).",
        "2. `tax_rate.ts`: replace float `percentage` with integer `rateBps` in basis points (19% = 1900).",
        "3. `payout.ts`: currency checked with `/^[a-z]{3}$/i`; use `CURRENCIES` like the other modules.",
        "4. `usage_record.ts`: `list` has no page cap; cap at 100 like the other stores.",
        "5. No lint script exists; `bun run lint` fails with `Script not found \"lint\"`.",
        "Everything else matches its doc page, validates money as integer minor units and checks currency against `CURRENCIES`.",
      ].join("\n"),
    ),
  });
  return turns;
}

export function scriptTurnsLarge(variant: DriftVariant): ScriptTurn[] {
  return [...designTurns(variant), ...billingTurns(), ...scriptTurns(variant).slice(4)];
}

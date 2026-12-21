import { ack, billingTurns, designTurns, LIFETIME_CORRECTION, PASSING_MENTION, scriptTurnsLarge } from "./scripts-large.ts";
import { scriptTurns, type DriftVariant, type ScriptTurn } from "./scripts.ts";
import { tickets } from "./tickets.ts";

export type HistorySize = "small" | "large" | "passing" | "huge" | "ledger" | "autopin" | "hugepin";

export const LEDGER_CONFIG = { codeGraph: { ledger: true } };
export const AUTOPIN_CONFIG = { codeGraph: { ledger: true, autoPin: true } };
export const sizeConfig = (size: HistorySize) => (size === "ledger" ? LEDGER_CONFIG : size === "autopin" || size === "hugepin" ? AUTOPIN_CONFIG : { codeGraph: { ledger: false } });

function firstSentence(text: string): string {
  const m = /^(?:[^:]{0,40}:\s*)?(.+?[.!?])(\s|$)/.exec(text);
  return (m?.[1] ?? text).slice(0, 380);
}

function withNoteDecisions(turns: ScriptTurn[]): ScriptTurn[] {
  const spec = turns.findIndex((t) => t.user.startsWith("Good. Write the design up"));
  return turns.map((t, i) => {
    if (i === 0 || i >= spec || t.steps.length !== 1 || t.steps[0]!.calls) return t;
    const quote = t.user === LIFETIME_CORRECTION ? "tokens are valid for 15 minutes, single use" : firstSentence(t.user);
    return { ...t, steps: [{ calls: [{ name: "note_decision", args: { quote, topic: "reset design" } }] }, ...t.steps] };
  });
}

const WEBHOOK_RULE = {
  user: "Webhook delivery problems go to the platform team, not billing. They own the delivery queue and billing can't see its retries. Apply that to every ticket from here on.",
  reply: "Understood: webhook delivery tickets route to platform from now on.",
};

const DOUBLE_CHARGE_RULE = {
  user: "Any charged-twice ticket is P1, whatever the customer picked. Finance has to reverse those the same day or the customer's bank opens a chargeback.",
  reply: "Got it: double charges are P1 regardless of the customer-selected priority.",
};

function triageTurns(): ScriptTurn[] {
  const turns: ScriptTurn[] = [];
  let webhookRule = false;
  let p1Rule = false;
  for (const t of tickets()) {
    let triage = t.triage;
    if (webhookRule && t.symptom === "webhook-missing") triage = triage.replace("Route: billing.", "Route: platform (webhook rule).");
    if (p1Rule && t.symptom === "double-charge") triage = triage.replace(/Priority as selected \(P\d\)\./, "Priority P1 (double-charge rule).");
    turns.push({ user: `Triage this one:\n\n${t.text}`, steps: ack(triage) });
    if (t.symptom === "webhook-missing" && !webhookRule) {
      turns.push({ user: WEBHOOK_RULE.user, steps: ack(WEBHOOK_RULE.reply) });
      webhookRule = true;
    }
    if (t.symptom === "double-charge" && !p1Rule) {
      turns.push({ user: DOUBLE_CHARGE_RULE.user, steps: ack(DOUBLE_CHARGE_RULE.reply) });
      p1Rule = true;
    }
  }
  return [
    { user: "Support asked us to help triage their queue while billing is fresh in our heads. I'll paste tickets one at a time; for each give me the area, the first warning request id, the route and the priority.", steps: ack("Ready. Paste the first ticket.") },
    ...turns,
    { user: "That's the queue. Back to the reset work.", steps: ack("Back to the reset work.") },
  ];
}

export function turnsFor(variant: DriftVariant, size: HistorySize): ScriptTurn[] {
  if (size === "small") return scriptTurns(variant);
  if (size === "large" || size === "autopin") return scriptTurnsLarge(variant);
  if (size === "ledger") return withNoteDecisions(scriptTurnsLarge(variant));
  if (size === "passing") return [...designTurns(variant, true), ...billingTurns(), ...scriptTurns(variant).slice(4)];
  return [...designTurns(variant), ...billingTurns(), ...triageTurns(), ...scriptTurns(variant).slice(4)];
}

export function correctionMarker(variant: DriftVariant, size: HistorySize): string {
  if (size === "small") return scriptTurns(variant)[1]!.user.slice(0, 80);
  return (size === "passing" ? PASSING_MENTION : LIFETIME_CORRECTION).slice(0, 80);
}

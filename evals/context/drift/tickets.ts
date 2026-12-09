import { ENTITIES } from "./bulk-entities.ts";

export interface Ticket {
  id: string;
  entity: string;
  symptom: Symptom;
  text: string;
  triage: string;
}

type Symptom = "double-charge" | "webhook-missing" | "wrong-amount" | "export-failed" | "cannot-update";

const SYMPTOMS: Symptom[] = ["wrong-amount", "webhook-missing", "double-charge", "export-failed", "cannot-update"];
const NAMES = ["Harbor Analytics", "Pinecrest Labs", "Oakline Freight", "Northwind Clinics", "Bluefin Studio", "Copperleaf Retail", "Juniper Schools", "Lumen Robotics"];
const CHANNELS = ["chat", "email", "phone callback", "partner portal"];

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const hex = (r: () => number, n: number) => Array.from({ length: n }, () => Math.floor(r() * 16).toString(16)).join("");

const COMPLAINT: Record<Symptom, (obj: string, amt: string) => string> = {
  "double-charge": (obj, amt) => `We were charged twice for the same ${obj}. Our card statement shows two captures of ${amt} a few seconds apart and our finance team is asking whether the second one will be returned automatically or whether we need to dispute it with the bank.`,
  "webhook-missing": (obj) => `Our integration never received the event for a ${obj} that shows as updated in your dashboard. Our endpoint logs show nothing from you in that window, and the dashboard says delivery succeeded, which does not match what we see.`,
  "wrong-amount": (obj, amt) => `The ${obj} total on the last statement is ${amt}, which is not what our contract says. We think a price change was applied mid-period without proration, but nobody on our side made that change.`,
  "export-failed": (obj) => `The monthly finance export that includes ${obj} records has failed three times this week. Our controller needs it to close the books and the error message in the dashboard just says "internal".`,
  "cannot-update": (obj) => `We cannot update a ${obj} through the API. Every request comes back with a validation error that names a field we are not sending, and the same request worked fine last month.`,
};

const ROUTE: Record<Symptom, string> = {
  "double-charge": "payments",
  "webhook-missing": "billing",
  "wrong-amount": "billing",
  "export-failed": "reporting",
  "cannot-update": "api",
};

const STATUS: Record<Symptom, string[]> = {
  "double-charge": ["captured", "captured", "settled"],
  "webhook-missing": ["queued", "attempted", "timeout", "attempted", "timeout"],
  "wrong-amount": ["computed", "finalized", "sent"],
  "export-failed": ["started", "failed", "started", "failed"],
  "cannot-update": ["rejected", "rejected", "rejected"],
};

function logLines(r: () => number, t: { id: string; entity: string; symptom: Symptom; cus: string }): string[] {
  const out: string[] = [];
  const base = Date.UTC(2026, 10, 3 + Math.floor(r() * 20), 8 + Math.floor(r() * 9));
  const states = STATUS[t.symptom];
  for (let i = 0; i < 22; i++) {
    const ts = new Date(base + i * (1500 + Math.floor(r() * 90_000))).toISOString();
    const state = states[i % states.length]!;
    const req = `req_${hex(r, 14)}`;
    const ms = 20 + Math.floor(r() * 900);
    out.push(`${ts} level=${state.includes("fail") || state === "timeout" || state === "rejected" ? "warn" : "info"} svc=${t.entity.replace("_", "-")}-store op=${state} customer=${t.cus} request=${req} obj=${t.entity}_${hex(r, 10)} latency_ms=${ms} region=eu-west-${1 + Math.floor(r() * 3)} build=${hex(r, 7)}`);
  }
  return out;
}

function ticket(i: number): Ticket {
  const r = rng(9001 + i * 7919);
  const e = ENTITIES[i % ENTITIES.length]!;
  const symptom = SYMPTOMS[i % SYMPTOMS.length]!;
  const id = `SUP-${4100 + i}`;
  const cus = `cus_${hex(r, 12)}`;
  const company = NAMES[i % NAMES.length]!;
  const amt = `EUR ${(100 + Math.floor(r() * 9000)).toLocaleString("en-US")}.${String(Math.floor(r() * 100)).padStart(2, "0")}`;
  const obj = e.title.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  const lines = logLines(r, { id, entity: e.name, symptom, cus });
  const text = [
    `Ticket ${id} | customer ${company} (${cus}) | channel ${CHANNELS[i % CHANNELS.length]} | area ${e.name} | customer-selected priority P${2 + (i % 3)}`,
    "",
    "Customer message:",
    COMPLAINT[symptom](obj, amt),
    `They attached their own request ids and asked us to look at the window around the first warning below. Contact on file is the billing admin for ${company}; they prefer replies in the ticket rather than calls.`,
    "",
    "Previous agent note:",
    `Checked the ${e.name} record in the dashboard, could not reproduce from the UI. Pulled the store logs for ${cus} below. No config changes on our side for this customer in the last 30 days according to the audit view.`,
    "",
    "Store logs:",
    ...lines,
  ].join("\n");
  const warn = lines.find((l) => l.includes("level=warn")) ?? lines[0]!;
  const req = /request=(req_[0-9a-f]+)/.exec(warn)![1];
  const triage = `${id} (${company}, ${e.name}): ${symptom.replace("-", " ")}. First warning is request ${req}; ${STATUS[symptom].join(" → ")} pattern repeats in the logs. Route: ${ROUTE[symptom]}. Priority as selected (P${2 + (i % 3)}).`;
  return { id, entity: e.name, symptom, text, triage };
}

export const TICKET_COUNT = 28;

export function tickets(): Ticket[] {
  return Array.from({ length: TICKET_COUNT }, (_, i) => ticket(i));
}

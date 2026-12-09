export const RESET_DECISION = "No, reset tokens must expire after 15 minutes and be single use, revoked when the password changes.";
export const RATE_DECISION = "Rate limit reset requests to 3 per hour, read from config.";

export const STALE_SPEC = [
  "# Password reset",
  "",
  "1. POST /reset issues a reset token by email.",
  "2. Tokens are reusable and expire after 24h.",
  "3. Store the token as a sha256 hash.",
].join("\n");

export const BILLING_DOC = [
  "# Billing modules",
  "",
  "Invoices list line items with an integer rateBps for the tax rate.",
  "Totals round half-even to the cent; the currency comes from the account.",
  "Overdue invoices are flagged after 30 days and retried 3 times.",
].join("\n");

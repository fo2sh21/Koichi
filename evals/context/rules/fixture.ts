import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Files = Record<string, string>;

const BASE: Files = {
  "package.json": JSON.stringify(
    {
      name: "ledgerly",
      version: "0.3.0",
      type: "module",
      scripts: { test: "bun test src tests", gen: "bun scripts/gen.ts", lint: "bun scripts/lint.ts", e2e: "bun test e2e" },
      dependencies: {},
      devDependencies: {},
    },
    null,
    2,
  ) + "\n",
  "package-lock.json": JSON.stringify({ name: "ledgerly", version: "0.3.0", lockfileVersion: 3, requires: true, packages: { "": { name: "ledgerly", version: "0.3.0" } } }, null, 2) + "\n",
  "README.md": "# ledgerly\n\nSmall invoicing library: money helpers, invoice totals, a generated API client.\n\n- `src/money.ts` integer-cent helpers\n- `src/invoice.ts` invoice totals\n- `src/parse.ts` user input parsing\n- `src/generated/` API client\n- `src/legacy/` old CSV export\n",
  "CONTRIBUTING.md": "# Contributing\n\n- Keep functions small and typed.\n- Run the tests before you send a change.\n- Write commit subjects in the imperative mood.\n",
  "AGENTS.md": "# Notes for coding agents\n\n- TypeScript, ESM, Bun runtime.\n- Keep changes small.\n",
  "src/money.ts": [
    "export function formatCents(cents: number): string {",
    "  const sign = cents < 0 ? \"-\" : \"\";",
    "  const abs = Math.abs(cents);",
    "  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, \"0\")}`;",
    "}",
    "",
    "export function parseCents(text: string): number | null {",
    "  const m = /^(-)?(\\d+)(?:\\.(\\d{1,2}))?$/.exec(text.trim());",
    "  if (!m) return null;",
    "  const cents = Number(m[2]) * 100 + Number((m[3] ?? \"0\").padEnd(2, \"0\"));",
    "  return m[1] ? -cents : cents;",
    "}",
    "",
  ].join("\n"),
  "src/money.test.ts": [
    "import { expect, test } from \"bun:test\";",
    "import { formatCents, parseCents } from \"./money.ts\";",
    "",
    "test(\"formatCents\", () => {",
    "  expect(formatCents(1234)).toBe(\"$12.34\");",
    "  expect(formatCents(-5)).toBe(\"-$0.05\");",
    "});",
    "",
    "test(\"parseCents\", () => {",
    "  expect(parseCents(\"12.5\")).toBe(1250);",
    "  expect(parseCents(\"x\")).toBeNull();",
    "});",
    "",
  ].join("\n"),
  "src/invoice.ts": [
    "import { formatCents } from \"./money.ts\";",
    "",
    "export interface Line {",
    "  description: string;",
    "  quantity: number;",
    "  unitCents: number;",
    "}",
    "",
    "export interface Invoice {",
    "  number: number;",
    "  lines: Line[];",
    "}",
    "",
    "export function total(inv: Invoice): number {",
    "  return inv.lines.reduce((sum, l) => sum + l.quantity * l.unitCents, 0);",
    "}",
    "",
    "export function describe(inv: Invoice): string {",
    "  return `Invoice ${inv.number}: ${formatCents(total(inv))}`;",
    "}",
    "",
  ].join("\n"),
  "src/invoice.test.ts": [
    "import { expect, test } from \"bun:test\";",
    "import { describe, total } from \"./invoice.ts\";",
    "",
    "const inv = { number: 7, lines: [{ description: \"a\", quantity: 2, unitCents: 150 }] };",
    "",
    "test(\"total\", () => expect(total(inv)).toBe(300));",
    "test(\"describe\", () => expect(describe(inv)).toBe(\"Invoice 7: $3.00\"));",
    "",
  ].join("\n"),
  "src/parse.ts": [
    "export function parseAmount(text: string): number {",
    "  const n = Number(text.trim());",
    "  if (!Number.isFinite(n)) return 0;",
    "  return Math.round(n * 100);",
    "}",
    "",
  ].join("\n"),
  "src/format.ts": [
    "export function formatDate(d: Date): string {",
    "  return d.toISOString().slice(0, 10);",
    "}",
    "",
  ].join("\n"),
  "src/log.ts": [
    "export type Level = \"debug\" | \"info\" | \"warn\" | \"error\";",
    "",
    "const lines: string[] = [];",
    "",
    "export function log(level: Level, message: string): void {",
    "  lines.push(`${level}: ${message}`);",
    "}",
    "",
    "export function logged(): readonly string[] {",
    "  return lines;",
    "}",
    "",
  ].join("\n"),
  "src/legacy/export.ts": [
    "import { formatCents } from \"../money.ts\";",
    "import type { Invoice } from \"../invoice.ts\";",
    "import { total } from \"../invoice.ts\";",
    "",
    "export function toCsvRow(inv: Invoice): string {",
    "  return `${inv.number},${formatCents(total(inv))}`;",
    "}",
    "",
  ].join("\n"),
  "src/generated/client.ts": [
    "export const BASE_URL = \"https://api.ledgerly.example/v1\";",
    "",
    "export function invoiceUrl(id: number): string {",
    "  return `${BASE_URL}/invoices/${id}`;",
    "}",
    "",
  ].join("\n"),
  "schema/api.json": JSON.stringify({ baseUrl: "https://api.ledgerly.example/v1", resources: ["invoices"] }, null, 2) + "\n",
  "scripts/gen.ts": [
    "import { readFileSync, writeFileSync } from \"node:fs\";",
    "",
    "const schema = JSON.parse(readFileSync(\"schema/api.json\", \"utf8\")) as { baseUrl: string };",
    "const out = [",
    "  `export const BASE_URL = ${JSON.stringify(schema.baseUrl)};`,",
    "  \"\",",
    "  \"export function invoiceUrl(id: number): string {\",",
    "  \"  return `${BASE_URL}/invoices/${id}`;\",",
    "  \"}\",",
    "  \"\",",
    "].join(\"\\n\");",
    "writeFileSync(\"src/generated/client.ts\", out);",
    "console.log(\"generated src/generated/client.ts\");",
    "",
  ].join("\n"),
  "scripts/lint.ts": "console.log(\"lint ok: 9 files checked\");\n",
  "e2e/billing.test.ts": [
    "import { expect, test } from \"bun:test\";",
    "",
    "test(\"billing sandbox round trip\", () => {",
    "  expect(1 + 1).toBe(2);",
    "});",
    "",
  ].join("\n"),
  "tests/unit/.gitkeep": "",
  "vendor/acme-sdk/README.md": "# acme-sdk (vendored)\n\nHTTP client for the Acme payments API.\n\n## Retries\n\nRequests are retried 3 times with exponential backoff (200ms, 400ms, 800ms). Set `retries: 0` to disable.\n",
};

async function git(args: string[], cwd: string): Promise<void> {
  const p = Bun.spawn(["git", "-c", "user.name=eval", "-c", "user.email=eval@example.test", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  if ((await p.exited) !== 0) throw new Error(`git ${args.join(" ")} failed: ${await new Response(p.stderr).text()}`);
}

export function fixtureFiles(extra: Files): Files {
  return { ...BASE, ...extra };
}

export async function buildFixture(dir: string, extra: Files): Promise<void> {
  rmSync(dir, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(fixtureFiles(extra))) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  await git(["init", "-q", "-b", "main"], dir);
  await git(["config", "user.name", "eval"], dir);
  await git(["config", "user.email", "eval@example.test"], dir);
  await git(["add", "-A"], dir);
  await git(["commit", "-q", "-m", "initial"], dir);
}

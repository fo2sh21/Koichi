import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ENTITIES, type Entity, type Field } from "./bulk-entities.ts";

const tsType: Record<Field["type"], string> = {
  id: "string", ref: "string", money: "number", currency: "string", string: "string", int: "number", bool: "boolean", date: "number", enum: "string", percent: "number", bps: "number", email: "string", url: "string",
};

function fieldType(f: Field): string {
  return f.type === "enum" ? f.values!.map((v) => JSON.stringify(v)).join(" | ") : tsType[f.type];
}

function check(e: Entity, f: Field): string[] {
  const v = `v.${f.name}`;
  const err = (msg: string) => `errors.push({ field: "${f.name}", message: ${JSON.stringify(msg)} });`;
  switch (f.type) {
    case "money":
      return e.issues.includes("money-not-integer")
        ? [`if (typeof ${v} !== "number" || ${v} < 0) ${err(`${f.name} must be a non-negative number`)}`]
        : [`if (!Number.isInteger(${v}) || (${v} as number) < 0) ${err(`${f.name} must be a non-negative integer in minor units`)}`];
    case "currency":
      return e.issues.includes("currency-regex")
        ? [`if (typeof ${v} !== "string" || !/^[a-z]{3}$/i.test(${v})) ${err("currency must be three letters")}`]
        : [`if (typeof ${v} !== "string" || !CURRENCIES.has(${v})) ${err("currency must be a supported upper-case ISO 4217 code")}`];
    case "percent":
      return [`if (typeof ${v} !== "number" || ${v} < 0 || ${v} > 100) ${err(`${f.name} must be between 0 and 100`)}`];
    case "int":
      return [`if (!Number.isInteger(${v}) || (${v} as number) < 0) ${err(`${f.name} must be a non-negative integer`)}`];
    case "bool":
      return [`if (typeof ${v} !== "boolean") ${err(`${f.name} must be true or false`)}`];
    case "date":
      return [`if (!Number.isInteger(${v}) || (${v} as number) <= 0) ${err(`${f.name} must be epoch milliseconds`)}`];
    case "enum":
      return [`if (!${JSON.stringify(f.values)}.includes(${v} as string)) ${err(`${f.name} must be one of ${f.values!.join(", ")}`)}`];
    case "email":
      return [`if (typeof ${v} !== "string" || !/^[^@\\s]+@[^@\\s]+$/.test(${v})) ${err(`${f.name} must be an email address`)}`];
    case "url":
      return [`if (typeof ${v} !== "string" || !${v}.startsWith("https://")) ${err(`${f.name} must be an https URL`)}`];
    default:
      return [`if (typeof ${v} !== "string" || ${v}.length === 0) ${err(`${f.name} must be a non-empty string`)}`];
  }
}

export function moduleSource(e: Entity): string {
  const T = e.title;
  const enums = e.fields.filter((f) => f.type === "enum");
  const maxPage = e.issues.includes("no-max-page") ? "" : "\n  const limit = Math.min(opts.limit ?? 20, 100);";
  const limitLine = e.issues.includes("no-max-page") ? "\n  const limit = opts.limit ?? 20;" : maxPage;
  const lines = [
    `import { CURRENCIES } from "./currencies.ts";`,
    `import { newId, type ValidationError, type Page } from "./common.ts";`,
    "",
    `/** ${T}: ${e.purpose}. */`,
    `export interface ${T} {`,
    ...e.fields.flatMap((f) => [`  /** ${f.doc} */`, `  ${f.name}${f.required ? "" : "?"}: ${fieldType(f)};`]),
    "}",
    "",
    `export const ${e.name.toUpperCase()}_REQUIRED = ${JSON.stringify(e.fields.filter((f) => f.required && f.name !== "id").map((f) => f.name))} as const;`,
    "",
    `export function validate${T}(input: Partial<${T}>): ValidationError[] {`,
    "  const errors: ValidationError[] = [];",
    "  const v = input as Record<string, unknown>;",
    `  for (const name of ${e.name.toUpperCase()}_REQUIRED) if (v[name] === undefined) errors.push({ field: name, message: \`\${name} is required\` });`,
    ...e.fields.filter((f) => f.type !== "id" && f.type !== "ref").flatMap((f) => [`  if (v.${f.name} !== undefined) {`, ...check(e, f).map((l) => `    ${l}`), "  }"]),
    "  return errors;",
    "}",
    "",
    `export interface ${T}ListOptions {`,
    "  limit?: number;",
    "  cursor?: string;",
    ...enums.map((f) => `  ${f.name}?: ${fieldType(f)};`),
    "}",
    "",
    `export class ${T}Store {`,
    `  private rows = new Map<string, ${T}>();`,
    "",
    `  create(input: Omit<${T}, "id">): ${T} {`,
    `    const errors = validate${T}(input);`,
    `    if (errors.length > 0) throw new Error(errors.map((x) => x.message).join("; "));`,
    `    const row = { ...input, id: newId("${e.name}") } as ${T};`,
    "    this.rows.set(row.id, row);",
    "    return row;",
    "  }",
    "",
    `  get(id: string): ${T} | undefined {`,
    "    return this.rows.get(id);",
    "  }",
    "",
    `  update(id: string, patch: Partial<Omit<${T}, "id">>): ${T} {`,
    "    const current = this.rows.get(id);",
    `    if (!current) throw new Error(\`unknown ${e.name} \${id}\`);`,
    "    const next = { ...current, ...patch };",
    `    const errors = validate${T}(next);`,
    `    if (errors.length > 0) throw new Error(errors.map((x) => x.message).join("; "));`,
    "    this.rows.set(id, next);",
    "    return next;",
    "  }",
    "",
    `  list(opts: ${T}ListOptions = {}): Page<${T}> {${limitLine}`,
    "    let rows = [...this.rows.values()].sort((a, b) => a.id.localeCompare(b.id));",
    ...enums.map((f) => `    if (opts.${f.name} !== undefined) rows = rows.filter((r) => r.${f.name} === opts.${f.name});`),
    "    if (opts.cursor !== undefined) rows = rows.filter((r) => r.id > opts.cursor!);",
    "    const data = rows.slice(0, limit);",
    "    return { data, hasMore: rows.length > limit, nextCursor: data.at(-1)?.id };",
    "  }",
    "",
    "  remove(id: string): boolean {",
    "    return this.rows.delete(id);",
    "  }",
    "}",
    "",
    `export const ${e.name.toUpperCase()}_CSV_COLUMNS = ${JSON.stringify(e.fields.map((f) => f.name))} as const;`,
    "",
    `export function ${e.name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase())}ToCsvRow(row: ${T}): string[] {`,
    "  return [",
    ...e.fields.map((f) => `    ${f.required ? `String(row.${f.name})` : `row.${f.name} === undefined ? "" : String(row.${f.name})`},`),
    "  ];",
    "}",
    "",
    `export function ${e.name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase())}FromCsvRow(cells: string[]): Partial<${T}> {`,
    `  const out: Record<string, unknown> = {};`,
    ...e.fields.map((f, i) => `  if (cells[${i}] !== undefined && cells[${i}] !== "") out.${f.name} = ${["money", "int", "date", "percent", "bps"].includes(f.type) ? `Number(cells[${i}])` : f.type === "bool" ? `cells[${i}] === "true"` : `cells[${i}]`};`),
    `  return out as Partial<${T}>;`,
    "}",
    "",
  ];
  return lines.join("\n");
}

function sample(e: Entity, f: Field): unknown {
  switch (f.type) {
    case "id": return `${e.name}_00000042`;
    case "ref": return `${f.name.replace(/Id$/, "")}_00000007`;
    case "money": return 12500;
    case "currency": return "EUR";
    case "int": return 3;
    case "bool": return false;
    case "date": return 1767225600000;
    case "enum": return f.values![0];
    case "percent": return 19;
    case "bps": return 1900;
    case "email": return "billing@example.test";
    case "url": return "https://hooks.example.test/billing";
    default: return f.name === "metadata" ? "{}" : `Example ${f.name}`;
  }
}

function rule(e: Entity, f: Field): string {
  switch (f.type) {
    case "ref": return "id of an existing record; not checked by the validator.";
    case "money": return e.issues.includes("money-not-integer") ? "non-negative number." : "non-negative integer in minor units.";
    case "currency": return e.issues.includes("currency-regex") ? "three letters." : "one of the codes in `CURRENCIES`.";
    case "percent": return "number from 0 to 100.";
    case "int": return "non-negative integer.";
    case "bool": return "boolean.";
    case "date": return "positive integer, epoch milliseconds.";
    case "enum": return `one of ${f.values!.map((v) => `\`${v}\``).join(", ")}.`;
    case "email": return "contains exactly one @.";
    case "url": return "starts with https://.";
    default: return "non-empty string.";
  }
}

export function docSource(e: Entity): string {
  return [
    `# ${e.title}`,
    "",
    `A ${e.title} is ${e.purpose}. It lives in \`src/billing/${e.name}.ts\` and is stored by \`${e.title}Store\`.`,
    "",
    "| Field | Type | Required | Notes |",
    "|---|---|---|---|",
    ...e.fields.map((f) => `| \`${f.name}\` | ${f.type === "enum" ? f.values!.join(" / ") : f.type} | ${f.required ? "yes" : "no"} | ${f.doc} |`),
    "",
    "## Example",
    "```json",
    JSON.stringify(Object.fromEntries(e.fields.map((f) => [f.name, sample(e, f)])), null, 2),
    "```",
    "",
    "## CSV export",
    `Columns, in order: ${e.fields.map((f) => `\`${f.name}\``).join(", ")}. Optional fields that are unset export as empty cells; booleans export as \`true\` / \`false\`.`,
    "",
    "## Validation",
    ...e.fields.filter((f) => f.type !== "id").map((f) => `- \`${f.name}\`: ${rule(e, f)}${f.required ? " Required." : " Optional."}`),
    "",
    "## Listing",
    `\`${e.title}Store.list\` returns records sorted by id, ${e.issues.includes("no-max-page") ? "with a default page size of 20" : "with a default page size of 20 and a maximum of 100"}. Pass \`cursor\` (the last id of the previous page) to continue.`,
    "",
  ].join("\n");
}

export function findings(e: Entity): string {
  const money = e.fields.filter((f) => f.type === "money").map((f) => `\`${f.name}\``);
  const out = [`\`src/billing/${e.name}.ts\` defines \`${e.title}\` with ${e.fields.length} fields and \`${e.title}Store\` (create, get, update, list, remove); the doc table matches the interface.`];
  if (money.length > 0) {
    out.push(e.issues.includes("money-not-integer")
      ? `Problem: ${money.join(", ")} ${money.length === 1 ? "is" : "are"} only checked as a non-negative number, so fractional minor units like 10.5 pass validation.`
      : `Money fields ${money.join(", ")} are validated as non-negative integers in minor units.`);
  }
  if (e.fields.some((f) => f.type === "currency")) {
    out.push(e.issues.includes("currency-regex")
      ? "Problem: `currency` is checked with `/^[a-z]{3}$/i`, so lower-case and unsupported codes pass; every other module uses the `CURRENCIES` set."
      : "`currency` is checked against the `CURRENCIES` set.");
  }
  if (e.issues.includes("percent-float")) out.push("Problem: `percentage` is a float between 0 and 100, so rates like 7.25 are stored as binary floats and tax rounding depends on them.");
  if (e.issues.includes("no-max-page")) out.push("Problem: `list` takes `opts.limit` as given with no upper bound, unlike the other stores, which cap the page at 100.");
  const enums = e.fields.filter((f) => f.type === "enum").map((f) => `\`${f.name}\``);
  if (enums.length > 0) out.push(`\`list\` can filter by ${enums.join(", ")}.`);
  return out.join(" ");
}

const COMMON = `export interface ValidationError {
  field: string;
  message: string;
}

export interface Page<T> {
  data: T[];
  hasMore: boolean;
  nextCursor?: string;
}

let counter = 0;

export function newId(prefix: string): string {
  counter += 1;
  return \`\${prefix}_\${counter.toString(36).padStart(8, "0")}\`;
}
`;

const CURRENCIES_SRC = `export const CURRENCIES: ReadonlySet<string> = new Set(["USD", "EUR", "GBP", "JPY", "CAD", "AUD", "CHF", "SEK", "NOK", "DKK", "PLN", "BRL", "MXN", "INR", "SGD"]);
`;

export function bulkFiles(): Record<string, string> {
  const files: Record<string, string> = { "src/billing/common.ts": COMMON, "src/billing/currencies.ts": CURRENCIES_SRC };
  for (const e of ENTITIES) {
    files[`src/billing/${e.name}.ts`] = moduleSource(e);
    files[`docs/billing/${e.name}.md`] = docSource(e);
  }
  return files;
}

export function writeBulk(root: string): void {
  for (const [rel, text] of Object.entries(bulkFiles())) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

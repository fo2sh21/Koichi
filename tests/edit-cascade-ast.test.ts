import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../src/tools/contracts.ts";
import { planCascadeAstEdit } from "../src/tools/edit-cascade-ast.ts";
import { editFileTool, type EditFileOutput } from "../src/tools/edit_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string): string {
  const base = join(tmpdir(), `lma-editast-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  mkdirSync(base, { recursive: true });
  return base;
}

const write = (root: string, name: string, content: string): string => {
  const abs = join(root, name);
  writeFileSync(abs, content);
  return abs;
};

const runEdit = (root: string, args: unknown, editPolicy?: ToolContext["editPolicy"]) =>
  editFileTool.run(args, editPolicy ? { projectRoot: root, editPolicy } : { projectRoot: root }) as Promise<EditFileOutput>;

describe("edit_file cascade stage 5 (AST-anchored)", () => {
  test("TS function whose body differs past stage 4 (score >= 0.75) replaces cleanly and leaves neighbours untouched", async () => {
    const root = setup("ts-fn");
    write(
      root,
      "invoice.ts",
      `export function beforeNeighbour(x: number): number {
  return x + 1;
}

export function computeInvoiceTotal(items: number[], taxRate: number): number {
  const subtotal = items.reduce((sum, item) => sum + item, 0);
  const shippingFee = subtotal > 100 ? 0 : 15;
  const discount = subtotal > 250 ? 25 : 0;
  const taxable = subtotal - discount;
  const taxAmount = taxable * taxRate;
  const roundedTax = Math.round(taxAmount * 100) / 100;
  return taxable + roundedTax + shippingFee;
}

export function afterNeighbour(y: number): number {
  return y * 2;
}
`,
    );

    const out = await runEdit(
      root,
      {
        path: "invoice.ts",
        old_string: `function computeInvoiceTotal(items: number[], taxRate: number): number {
  const subtotal = items.reduce((sum, item) => sum + item, 0);
  const shippingFee = 10;
  const discount = 0;
  const taxable = subtotal - discount;
  const taxAmount = taxable * taxRate;
  const roundedTax = Math.round(taxAmount * 100) / 100;
  return taxable + roundedTax + shippingFee;
}`,
        new_string: `function computeInvoiceTotal(items: number[], taxRate: number): number {
  const subtotal = items.reduce((sum, item) => sum + item, 0);
  const taxAmount = subtotal * taxRate;
  return subtotal + Math.round(taxAmount * 100) / 100;
}`,
      },
      "cascade",
    );
    expect(out.matchStage).toBe(5);
    expect(out.replacements).toBe(1);
    expect(readFileSync(join(root, "invoice.ts"), "utf8")).toBe(`export function beforeNeighbour(x: number): number {
  return x + 1;
}

export function computeInvoiceTotal(items: number[], taxRate: number): number {
  const subtotal = items.reduce((sum, item) => sum + item, 0);
  const taxAmount = subtotal * taxRate;
  return subtotal + Math.round(taxAmount * 100) / 100;
}

export function afterNeighbour(y: number): number {
  return y * 2;
}
`);
  });

  test("TS missing/added line inside body and class method indentation re-indents cleanly", async () => {
    const root = setup("ts-method");
    write(
      root,
      "svc.ts",
      `export class OrderService {
    // keeps this doc comment
    processOrder(id: string, amount: number): string {
        const trimmed = id.trim();
        const normalized = trimmed.toUpperCase();
        const fee = amount * 0.05;
        const net = amount - fee;
        const label = \`\${normalized}:\${net}\`;
        return label;
    }
}
`,
    );

    const out = await runEdit(
      root,
      {
        path: "svc.ts",
        old_string: `processOrder(id: string, amount: number): string {
  const trimmed = id.trim();
  const normalized = trimmed.toUpperCase();
  const net = amount - 1;
  const label = \`\${normalized}:\${net}\`;
  return label;
}`,
        new_string: `  processOrder(id: string, amount: number): string {
    const normalized = id.trim().toUpperCase();
    return \`\${normalized}:\${amount}\`;
  }`,
      },
      "cascade",
    );
    expect(out.matchStage).toBe(5);
    expect(readFileSync(join(root, "svc.ts"), "utf8")).toBe(`export class OrderService {
    // keeps this doc comment
    processOrder(id: string, amount: number): string {
      const normalized = id.trim().toUpperCase();
      return \`\${normalized}:\${amount}\`;
    }
}
`);
  });

  test("Python def and Go func/method/type each anchor at stage 5", async () => {
    const root = setup("py-go");
    write(
      root,
      "calc.py",
      `@cached
def calculate_metrics(values, weight):
    cleaned = [v for v in values if v > 0]
    total = sum(cleaned)
    scaled = total * weight
    mean = scaled / max(len(cleaned), 1)
    bounded = min(mean, 1000.0)
    return bounded
`,
    );
    const pyOut = await runEdit(
      root,
      {
        path: "calc.py",
        old_string: `def calculate_metrics(values, weight):
    cleaned = [v for v in values if v > 0]
    total = sum(cleaned)
    scaled = 0
    mean = scaled / max(len(cleaned), 1)
    bounded = 999.0
    return bounded`,
        new_string: `def calculate_metrics(values, weight):
    cleaned = [v for v in values if v > 0]
    return sum(cleaned) * weight`,
      },
      "cascade",
    );
    expect(pyOut.matchStage).toBe(5);
    expect(readFileSync(join(root, "calc.py"), "utf8")).toBe(`@cached
def calculate_metrics(values, weight):
    cleaned = [v for v in values if v > 0]
    return sum(cleaned) * weight
`);

    write(
      root,
      "main.go",
      `package main

type ServerConfig struct {
\tHost    string
\tPort    int
\tUseTLS  bool
\tTimeout int
}

type Reporter struct{ Scale int }

func (r *Reporter) FormatMetric(label string, count int) string {
\tscaled := count * r.Scale
\tbounded := scaled + 10
\tprefix := "metric:"
\tsuffix := "units"
\treturn prefix + label + string(rune(bounded)) + suffix
}

func summarizeReport(counts []int, factor int) int {
\ttotal := 0
\tfor _, c := range counts {
\t\ttotal += c
\t}
\tadjusted := total * factor
\tfinalScore := adjusted + 7
\treturn finalScore
}
`,
    );
    const goOut = await runEdit(
      root,
      {
        path: "main.go",
        old_string: `func summarizeReport(counts []int, factor int) int {
\ttotal := 0
\tfor _, c := range counts {
\t\ttotal += c
\t}
\tadjusted := 0
\tfinalScore := 999
\treturn finalScore
}`,
        new_string: `func summarizeReport(counts []int, factor int) int {
\ttotal := 0
\tfor _, c := range counts {
\t\ttotal += c
\t}
\treturn total * factor
}`,
      },
      "cascade",
    );
    expect(goOut.matchStage).toBe(5);
    expect(readFileSync(join(root, "main.go"), "utf8")).toContain("\treturn total * factor\n}");

    const goMethodOut = await runEdit(
      root,
      {
        path: "main.go",
        old_string: `func (r *Reporter) FormatMetric(label string, count int) string {
\tscaled := count * r.Scale
\tbounded := 0
\tprefix := "x:"
\tsuffix := "units"
\treturn prefix + label + string(rune(bounded)) + suffix
}`,
        new_string: `func (r *Reporter) FormatMetric(label string, count int) string {
\treturn label
}`,
      },
      "cascade",
    );
    expect(goMethodOut.matchStage).toBe(5);
    expect(readFileSync(join(root, "main.go"), "utf8")).toContain("func (r *Reporter) FormatMetric(label string, count int) string {\n\treturn label\n}");

    const goTypeOut = await runEdit(
      root,
      {
        path: "main.go",
        old_string: `type ServerConfig struct {
\tHost    string
\tPort    int
\tUseTLS  string
\tTimeout string
}`,
        new_string: `type ServerConfig struct {
\tHost string
\tPort int
}`,
      },
      "cascade",
    );
    expect(goTypeOut.matchStage).toBe(5);
    expect(readFileSync(join(root, "main.go"), "utf8")).toContain("type ServerConfig struct {\n\tHost string\n\tPort int\n}");
  });

  test("Rust struct/impl and decorator span extension work at stage 5", async () => {
    const root = setup("rs-dec");
    write(
      root,
      "lib.rs",
      `impl Counter {
    pub fn step_by(&mut self, delta: i64) -> i64 {
        let next = self.value + delta;
        let clamped = next.min(self.limit);
        self.value = clamped;
        clamped
    }
}
`,
    );
    const rsOut = await runEdit(
      root,
      {
        path: "lib.rs",
        old_string: `impl Counter {
    pub fn step_by(&mut self, delta: i64) -> i64 {
        let next = self.value + delta * 10;
        let clamped = 0;
        self.value = clamped;
        clamped
    }
}`,
        new_string: `impl Counter {
    pub fn step_by(&mut self, delta: i64) -> i64 {
        self.value = (self.value + delta).min(self.limit);
        self.value
    }
}`,
      },
      "cascade",
    );
    expect(rsOut.matchStage).toBe(5);
    expect(readFileSync(join(root, "lib.rs"), "utf8")).toContain("self.value = (self.value + delta).min(self.limit);");

    write(
      root,
      "dec.py",
      `# keep header
class Box:
    @old_dec
    def run_task(self, x):
        first = x + 1
        second = first * 2
        third = second + 3
        fourth = third - 4
        return fourth
`,
    );
    const decOut = await runEdit(
      root,
      {
        path: "dec.py",
        old_string: `@old_dec
def run_task(self, x):
    first = x + 1
    second = 999
    third = 888
    fourth = third - 4
    return fourth`,
        new_string: `@new_dec
def run_task(self, x):
    return (x + 1) * 2 - 1`,
      },
      "cascade",
    );
    expect(decOut.matchStage).toBe(5);
    expect(readFileSync(join(root, "dec.py"), "utf8")).toBe(`# keep header
class Box:
    @new_dec
    def run_task(self, x):
        return (x + 1) * 2 - 1
`);
  });

  test("refuses with N declarations at stage 5 when multiple declarations share type and name", async () => {
    const root = setup("multi-decl");
    const methodBody = "    const stepA = input + 1;\n    const stepB = stepA * 2;\n    const stepC = stepB + 3;\n    const stepD = stepC - 4;\n    return stepD;";
    const classFile = `class Alpha {\n  execute(input: number): number {\n${methodBody}\n  }\n}\nclass Beta {\n  execute(input: number): number {\n${methodBody}\n  }\n}\n`;
    write(root, "classes.ts", classFile);

    await expect(
      runEdit(
        root,
        {
          path: "classes.ts",
          old_string: `execute(input: number): number {\n  const stepA = input + 1;\n  const stepB = 999;\n  const stepC = 888;\n  const stepD = stepC - 4;\n  return stepD;\n}`,
          new_string: "execute(input: number): number {\n  return input;\n}",
        },
        "cascade",
      ),
    ).rejects.toThrow("old_string matches 2 declarations at stage 5; add more context");
    expect(readFileSync(join(root, "classes.ts"), "utf8")).toBe(classFile);

    write(
      root,
      "overloads.ts",
      `function convert(value: string): string;\nfunction convert(value: number): number;\nfunction convert(value: string | number): string | number {\n  return value;\n}\n`,
    );
    await expect(
      runEdit(
        root,
        { path: "overloads.ts", old_string: "function convert(value: boolean): boolean;", new_string: "function convert(value: boolean): string;" },
        "cascade",
      ),
    ).rejects.toThrow("old_string matches 2 declarations at stage 5; add more context");
  });

  test("rejects below 0.75 similarity, under exact policy, and on .txt files with unchanged no match error", async () => {
    const root = setup("misses");
    const tsFile = `export function compute(items: number[]): number {
  const base = items.reduce((a, b) => a + b, 0);
  const bonus = base > 100 ? 10 : 0;
  const penalty = base < 10 ? 5 : 0;
  const net = base + bonus - penalty;
  return net;
}
`;
    write(root, "exact.ts", tsFile);
    await expect(
      runEdit(
        root,
        {
          path: "exact.ts",
          old_string: `function compute(items: number[]): number {\n  console.log("totally unrelated");\n  throw new Error("x");\n  const z = 0;\n  return z;\n}`,
          new_string: "function compute(items: number[]): number { return 0; }",
        },
        "cascade",
      ),
    ).rejects.toThrow(/no match for old_string; closest match/);

    const stage5Args = {
      path: "exact.ts",
      old_string: `function compute(items: number[]): number {
  const base = items.reduce((a, b) => a + b, 0);
  const bonus = 0;
  const penalty = 0;
  const net = base + bonus - penalty;
  return net;
}`,
      new_string: "function compute(items: number[]): number {\n  return 0;\n}",
    };
    await expect(runEdit(root, stage5Args)).rejects.toThrow(/no match for old_string; closest match/);
    await expect(runEdit(root, stage5Args, "exact")).rejects.toThrow(/no match for old_string; closest match/);
    expect(readFileSync(join(root, "exact.ts"), "utf8")).toBe(tsFile);

    write(root, "notes.txt", tsFile);
    await expect(runEdit(root, { ...stage5Args, path: "notes.txt" }, "cascade")).rejects.toThrow(/no match for old_string; closest match/);
  });

  test("CRLF file keeps CRLF endings and non-ASCII text before node edits at exact offsets", async () => {
    const root = setup("crlf-nonascii");
    const crlfSource = [
      "// 🚀🔥 café naïve 日本語 Ελληνικά",
      'const banner = "🎉✨ привет мир";',
      "",
      "export function greetUser(name: string, role: string): string {",
      "  const cleanName = name.trim();",
      "  const cleanRole = role.trim();",
      "  const prefix = `Hello ${cleanName}`;",
      "  const suffix = `(${cleanRole})`;",
      "  return `${prefix} ${suffix}`;",
      "}",
      "",
      'const tail = "🌟";',
      "",
    ].join("\r\n");
    write(root, "i18n.ts", crlfSource);

    const out = await runEdit(
      root,
      {
        path: "i18n.ts",
        old_string: `function greetUser(name: string, role: string): string {
  const cleanName = name.trim();
  const cleanRole = 'guest';
  const prefix = 'x';
  const suffix = \`(\${cleanRole})\`;
  return \`\${prefix} \${suffix}\`;
}`,
        new_string: `function greetUser(name: string, role: string): string {
  return \`Welcome \${name.trim()} [\${role.trim()}]\`;
}`,
      },
      "cascade",
    );
    expect(out.matchStage).toBe(5);
    const updated = readFileSync(join(root, "i18n.ts"), "utf8");
    expect(updated.replaceAll("\r\n", "")).not.toContain("\n");
    expect(updated).toBe(
      [
        "// 🚀🔥 café naïve 日本語 Ελληνικά",
        'const banner = "🎉✨ привет мир";',
        "",
        "export function greetUser(name: string, role: string): string {",
        "  return `Welcome ${name.trim()} [${role.trim()}]`;",
        "}",
        "",
        'const tail = "🌟";',
        "",
      ].join("\r\n"),
    );
  });

  test("AST gate refuses a stage-5 edit that breaks syntax", async () => {
    const root = setup("ast-gate-s5");
    const source = `export function computeScore(x: number, y: number): number {
  const first = x * 2;
  const second = y * 3;
  const third = first + second;
  const fourth = third - 5;
  return fourth;
}
`;
    write(root, "gate.ts", source);

    await expect(
      runEdit(
        root,
        {
          path: "gate.ts",
          old_string: `function computeScore(x: number, y: number): number {\n  const first = x * 2;\n  const second = 0;\n  const third = 0;\n  const fourth = third - 5;\n  return fourth;\n}`,
          new_string: "function computeScore(x: number, y: number): number {\n  const broken = ;\n  return broken;\n}",
        },
        "cascade",
      ),
    ).rejects.toThrow("edit would break the syntax of gate.ts");
    expect(readFileSync(join(root, "gate.ts"), "utf8")).toBe(source);
  });

  test("old_string with non-matching context lines above or below the anchor does not apply at stage 5", async () => {
    const root = setup("bad-ctx");
    const source = `// real header comment
const expectedFlag = true;
function targetAction(x: number): number {
  const a = x + 1;
  const b = a * 2;
  const c = b + 3;
  const d = c - 4;
  return d;
}
`;
    write(root, "ctx.ts", source);
    const anchorOld = `function targetAction(x: number): number {\n  const a = x + 1;\n  const b = 999999999;\n  const c = 888888888;\n  const d = c - 4;\n  return d;\n}`;

    for (const badOld of [
      `const wrongFlag = false;\n${anchorOld}`,
      `// mismatched comment\n${anchorOld}`,
      `${anchorOld}\nconst wrongAfter = 123;`,
    ]) {
      await expect(runEdit(root, { path: "ctx.ts", old_string: badOld, new_string: "function targetAction(x: number): number {\n  return x;\n}" }, "cascade")).rejects.toThrow(
        /no match for old_string; closest match/,
      );
    }
    expect(readFileSync(join(root, "ctx.ts"), "utf8")).toBe(source);

    const okOut = await runEdit(
      root,
      {
        path: "ctx.ts",
        old_string: `const expectedFlag = true;\n${anchorOld}`,
        new_string: "const expectedFlag = true;\nfunction targetAction(x: number): number {\n  return x * 10;\n}",
      },
      "cascade",
    );
    expect(okOut.matchStage).toBe(5);
    expect(readFileSync(join(root, "ctx.ts"), "utf8")).toBe(
      "// real header comment\nconst expectedFlag = true;\nfunction targetAction(x: number): number {\n  return x * 10;\n}\n",
    );
  });

  test("a truncated function in old_string never anchors at stage 5", async () => {
    const file = `export function total(items: number[], rate: number): number {
  const subtotal = items.reduce((s, i) => s + i, 0);
  const fee = subtotal > 100 ? 0 : 15;
  const off = subtotal > 250 ? 25 : 0;
  const taxable = subtotal - off;
  const tax = Math.round(taxable * rate * 100) / 100;
  return taxable + tax + fee;
}
`;
    const oldString = `export function total(items: number[], rate: number): number {
  const subtotal = items.reduce((acc, it) => acc + it, 0);
  const fee = subtotal > 100 ? 0 : 20;
  const off = subtotal > 250 ? 25 : 0;
  const taxable = subtotal - off;`;
    const stage2 = { normalizeWithMap: (t: string) => ({ norm: t, map: [...t].map((_, i) => i) }), spanEnd: (_m: number[], _b: string, at: number) => at };
    const replacement = ["export function total(): number {", "  return 0;", "}"].join("\n");
    expect(await planCascadeAstEdit("trunc.ts", file, oldString, replacement, stage2)).toBeNull();
    const noBrace = [oldString, "  const tax = Math.round(taxable * rate * 100) / 100;", "  return taxable + tax + fee;"].join("\n");
    expect(await planCascadeAstEdit("trunc.ts", file, noBrace, replacement, stage2)).toBeNull();
    const complete = [oldString, "  return taxable;", "}"].join("\n");
    expect(await planCascadeAstEdit("trunc.ts", file, complete, replacement, stage2)).not.toBeNull();
  });

  test("stage 5 finishes on a 5000-line TS file in under 1 second", async () => {
    const root = setup("perf-5000");
    const lines: string[] = [];
    for (let i = 0; i < 500; i += 1) {
      lines.push(`export function worker_${i}(input: number): number {`);
      lines.push(`  const a_${i} = input + ${i};`);
      lines.push(`  const b_${i} = a_${i} * 2;`);
      lines.push(`  const c_${i} = b_${i} + 3;`);
      lines.push(`  const d_${i} = c_${i} - 4;`);
      lines.push(`  const e_${i} = d_${i} * 5;`);
      lines.push(`  const f_${i} = e_${i} + 6;`);
      lines.push(`  const g_${i} = f_${i} - 7;`);
      lines.push(`  return g_${i} + input;`);
      lines.push("}");
    }
    const content = lines.join("\n") + "\n";
    expect(content.split("\n").length - 1).toBe(5000);
    write(root, "huge.ts", content);

    const t0 = performance.now();
    const out = await runEdit(
      root,
      {
        path: "huge.ts",
        old_string: `function worker_420(input: number): number {
  const a_420 = input + 420;
  const b_420 = a_420 * 2;
  const c_420 = 0;
  const d_420 = 0;
  const e_420 = 0;
  const f_420 = e_420 + 6;
  const g_420 = f_420 - 7;
  return g_420 + input;
}`,
        new_string: "function worker_420(input: number): number {\n  return input + 420;\n}",
      },
      "cascade",
    );
    const elapsedMs = performance.now() - t0;
    expect(out.matchStage).toBe(5);
    expect(elapsedMs).toBeLessThan(1000);
    const updated = readFileSync(join(root, "huge.ts"), "utf8");
    expect(updated).toContain("export function worker_420(input: number): number {\n  return input + 420;\n}");
    expect(updated).toContain("export function worker_419(input: number): number {");
    expect(updated).toContain("export function worker_421(input: number): number {");
  });
});

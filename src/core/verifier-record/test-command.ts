export interface TestCounts {
  passed: number;
  failed: number;
  skipped?: number;
  total: number;
}

const TEST_PART = [
  /^bun\s+test(\s|$)/,
  /^node\s+(.*\s)?--test(\s|$)/,
  /^(npm|pnpm|yarn|bun)\s+(run\s+)?test(\s|$)/,
  /^(npx\s+|bunx\s+|pnpm\s+exec\s+)?(vitest|jest)(\s|$)/,
  /^pytest(\s|$)/,
  /^python3?\s+-m\s+pytest(\s|$)/,
  /^cargo\s+test(\s|$)/,
  /^go\s+test(\s|$)/,
];

export function isTestCommand(command: string): boolean {
  return command
    .split(/&&|\|\||;|\n/)
    .map((p) => p.trim().replace(/^([A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, ""))
    .some((p) => TEST_PART.some((re) => re.test(p)));
}

function num(m: RegExpMatchArray | null | undefined, i = 1): number {
  return m ? Number(m[i]) : 0;
}

function counts(passed: number, failed: number, skipped?: number, total?: number): TestCounts {
  return { passed, failed, ...(skipped !== undefined && skipped > 0 ? { skipped } : {}), total: total ?? passed + failed + (skipped ?? 0) };
}

export function parseTestCounts(output: string): TestCounts | null {
  const text = output.replace(/\u001b\[[0-9;]*m/g, "");
  const cargo = [...text.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed;(?: (\d+) ignored;)?/g)];
  if (cargo.length > 0) {
    let p = 0;
    let f = 0;
    let s = 0;
    for (const m of cargo) {
      p += Number(m[1]);
      f += Number(m[2]);
      s += m[3] ? Number(m[3]) : 0;
    }
    return counts(p, f, s);
  }
  const jest = text.match(/^Tests:\s+(.*\d+ total)\s*$/m);
  if (jest) {
    const line = jest[1]!;
    return counts(num(line.match(/(\d+) passed/)), num(line.match(/(\d+) failed/)), num(line.match(/(\d+) skipped/)), num(line.match(/(\d+) total/)));
  }
  const vitest = text.match(/^\s*Tests\s+(.*)\((\d+)\)\s*$/m);
  if (vitest) {
    const line = vitest[1]!;
    return counts(num(line.match(/(\d+) passed/)), num(line.match(/(\d+) failed/)), num(line.match(/(\d+) skipped/)), Number(vitest[2]));
  }
  const bunPass = text.match(/^\s*(\d+) pass\s*$/m);
  const bunFail = text.match(/^\s*(\d+) fail\s*$/m);
  if (bunPass || bunFail) {
    const skip = text.match(/^\s*(\d+) skip\s*$/m);
    return counts(num(bunPass), num(bunFail), num(skip));
  }
  const nodePass = text.match(/^# pass (\d+)\s*$/m);
  const nodeFail = text.match(/^# fail (\d+)\s*$/m);
  if (nodePass || nodeFail) {
    const skip = text.match(/^# skipped (\d+)\s*$/m);
    return counts(num(nodePass), num(nodeFail), num(skip));
  }
  const pytest = text.match(/^=*\s*(.*\d+ (?:passed|failed).*) in [\d.]+s/m);
  if (pytest) {
    const line = pytest[1]!;
    return counts(num(line.match(/(\d+) passed/)), num(line.match(/(\d+) failed/)), num(line.match(/(\d+) skipped/)));
  }
  const goPass = (text.match(/^\s*--- PASS/gm) ?? []).length;
  const goFail = (text.match(/^\s*--- FAIL/gm) ?? []).length;
  if (goPass + goFail > 0) return counts(goPass, goFail);
  const goOk = (text.match(/^ok\s+\S+/gm) ?? []).length;
  const goPkgFail = (text.match(/^FAIL\s+\S+/gm) ?? []).length;
  if (goOk + goPkgFail > 0) return counts(goOk, goPkgFail);
  return null;
}

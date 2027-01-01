const FAILURE = /error|fail|exception|panic|traceback|assert|fatal/i;
const HINT = /warn|denied|not found/i;
const PASSING = /^\s*(?:\(pass\)|pass\b|ok\b|[✓✔√])|\b(?:0|no) (?:errors?|fail(?:ed|ures?|s)?)\b/i;

export function diagnosticRank(line: string): 0 | 1 | 2 {
  if (FAILURE.test(line)) return PASSING.test(line) ? 1 : 2;
  return HINT.test(line) ? 1 : 0;
}

export function pickDiagnostics(lines: readonly string[], max: number): string[] {
  const failures: number[] = [];
  const hints: number[] = [];
  lines.forEach((line, i) => {
    const rank = diagnosticRank(line);
    if (rank === 2 && failures.length < max) failures.push(i);
    else if (rank === 1 && hints.length < max) hints.push(i);
  });
  return [...failures, ...hints.slice(0, max - failures.length)].sort((a, b) => a - b).map((i) => lines[i]!);
}

const RUN = /[A-Za-z0-9+/_-]{16,}={0,2}/g;

export function base64PatternSpans(text: string, patterns: readonly RegExp[], maxChars: number): { start: number; end: number }[] {
  if (text.length > maxChars) return [];
  const spans: { start: number; end: number }[] = [];
  RUN.lastIndex = 0;
  let run: RegExpExecArray | null;
  while ((run = RUN.exec(text)) !== null) {
    const encoded = run[0];
    const decoded = Buffer.from(encoded, /[-_]/.test(encoded) ? "base64url" : "base64").toString("latin1");
    const hit = patterns.some((re) => {
      re.lastIndex = 0;
      return re.test(decoded);
    });
    if (hit) spans.push({ start: run.index, end: run.index + encoded.length });
  }
  return spans;
}

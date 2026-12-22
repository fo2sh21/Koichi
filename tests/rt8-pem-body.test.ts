import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { SECRET_VALUE_PATTERNS } from "../src/tools/contracts.ts";
import { StreamScrubber, scrubSecretValuesOnlyWithFlag, scrubStringWithFlag } from "../src/core/scrub.ts";

const DASHES = "-".repeat(5);
const HEADER = (kind = "RSA") => `${DASHES}BEGIN ${kind} PRIVATE KEY${DASHES}`;
const FOOTER = (kind = "RSA") => `${DASHES}END ${kind} PRIVATE KEY${DASHES}`;

function bodyLines(): [string, string, string] {
  const raw = randomBytes(100).toString("base64");
  return [raw.slice(0, 64), raw.slice(64, 128), raw.slice(128)];
}

function pem(kind = "RSA"): { full: string; lines: string[] } {
  const [a, b, short] = bodyLines();
  return { full: [HEADER(kind), a, b, short, FOOTER(kind)].join("\n"), lines: [a, b, short] };
}

function pemPattern(): RegExp {
  const re = SECRET_VALUE_PATTERNS.find((p) => p.source.includes("BEGIN [A-Z ]*PRIVATE KEY"));
  if (!re) throw new Error("PEM pattern missing");
  re.lastIndex = 0;
  return re;
}

describe("rt8 private key bodies are scrubbed", () => {
  test("bare header still matches alone and prose after it is kept", () => {
    const h = HEADER();
    const re = pemPattern();
    const match = re.exec(h);
    expect(match?.[0]).toBe(h);

    const bare = "x " + h + " y";
    expect(scrubStringWithFlag(bare).out).toBe("x [REDACTED:VALUE] y");

    const prose = `${h}\nThis is ordinary prose.\nIt stays exactly as written.`;
    const out = scrubStringWithFlag(prose).out;
    expect(out).toBe(`[REDACTED:VALUE]\nThis is ordinary prose.\nIt stays exactly as written.`);
    expect(out).toContain("ordinary prose");
    expect(scrubStringWithFlag(`${DASHES}BEGIN CERTIFICATE${DASHES}\nnot a private key`).out).toBe(
      `${DASHES}BEGIN CERTIFICATE${DASHES}\nnot a private key`,
    );
  });

  test("real LF, CRLF and indented bodies are scrubbed with their END line", () => {
    const header = HEADER();
    const footer = FOOTER();
    const [a, b, short] = bodyLines();
    const variants = [
      [header, a, b, short, footer].join("\n"),
      [header, "  " + a, "    " + b, "\t" + short, "  " + footer].join("\r\n"),
      [header, "\t" + a, "\t" + b, "\t" + short, "\t" + footer].join("\n"),
    ];
    for (const key of variants) {
      const out = scrubStringWithFlag(`before ${key} after`).out;
      expect(out).toBe("before [REDACTED:VALUE] after");
      for (const part of [a, b, short]) expect(out).not.toContain(part);
    }
  });

  test("escaped newline forms inside strings are scrubbed", () => {
    const [a, b, short] = bodyLines();
    for (const nl of ["\\n", "\\r\\n", "\\\\n"]) {
      const key = [HEADER(), a, b, short, FOOTER()].join(nl);
      const out = scrubStringWithFlag(`before ${key} after`).out;
      expect(out).toBe("before [REDACTED:VALUE] after");
      expect(out).not.toContain(a);
      expect(out).not.toContain(b);
    }
  });

  test("encrypted-key Proc-Type and DEK-Info lines plus blank line are scrubbed", () => {
    const [a, b, short] = bodyLines();
    const iv = randomBytes(16).toString("hex").toUpperCase();
    const key = [
      HEADER("RSA"),
      "Proc-Type: 4,ENCRYPTED",
      `DEK-Info: AES-128-CBC,${iv}`,
      "",
      a,
      b,
      short,
      FOOTER("RSA"),
    ].join("\n");
    const out = scrubStringWithFlag(`before ${key} after`).out;
    expect(out).toBe("before [REDACTED:VALUE] after");
    expect(out).not.toContain("Proc-Type");
    expect(out).not.toContain("DEK-Info");
    expect(out).not.toContain(a);
  });

  test("truncated output without END scrubs the body wherever it was cut", () => {
    const [a, b, short] = bodyLines();
    const truncated = [HEADER(), a, b].join("\n");
    const out = scrubStringWithFlag(truncated).out;
    expect(out).toBe("[REDACTED:VALUE]");
    expect(out).not.toContain(a);
    expect(out).not.toContain(b);

    const withTail = [HEADER(), a, b, short].join("\n");
    const tailOut = scrubStringWithFlag(withTail).out;
    expect(tailOut).toBe("[REDACTED:VALUE]");
    expect(tailOut).not.toContain(a);

    const withProse = `${withTail}\nordinary text stays`;
    const proseOut = scrubStringWithFlag(withProse).out;
    expect(proseOut).toBe(`[REDACTED:VALUE]\n${short}\nordinary text stays`);

    const cutJson = `{"private_key": "${[HEADER(), a, b.slice(0, 40)].join("\\n")}... [cut]`;
    expect(scrubStringWithFlag(cutJson).out).toBe(`{"private_key": "[REDACTED:VALUE]... [cut]`);
    const oneLine = `${HEADER()}\n${a}${b}`;
    expect(scrubStringWithFlag(`KEY="${oneLine}" next`).out).toBe('KEY="[REDACTED:VALUE]" next');
  });

  test("two keys in one text are both scrubbed and text between them is kept", () => {
    const first = pem("RSA");
    const second = pem("EC");
    const text = `start ${first.full} MIDDLE-MARKER ${second.full} end`;
    const out = scrubStringWithFlag(text).out;
    expect(out).toBe("start [REDACTED:VALUE] MIDDLE-MARKER [REDACTED:VALUE] end");
    for (const part of [...first.lines, ...second.lines]) expect(out).not.toContain(part);
  });

  test("JSON-wrapped key values are scrubbed too", () => {
    const { full, lines } = pem();
    const raw = JSON.stringify({ note: full, other: "keep me" });
    const out = scrubStringWithFlag(raw).out;
    expect(out).not.toContain(lines[0]);
    expect(out).not.toContain(lines[1]);
    expect(out).toContain("keep me");
  });

  test("StreamScrubber never emits body pieces for 1, 7 and 64 character chunks", () => {
    const first = pem();
    const secondLines = bodyLines();
    const escapedKey = [HEADER(), ...secondLines, FOOTER()].join("\\n");
    for (const [full, lines] of [
      [first.full, first.lines],
      [escapedKey, secondLines],
    ] as const) {
      for (const size of [1, 7, 64]) {
        const sc = new StreamScrubber();
        let out = "";
        const text = `prefix ${full} suffix`;
        for (let i = 0; i < text.length; i += size) out += sc.push(text.slice(i, i + size));
        out += sc.flush();
        expect(out).toBe("prefix [REDACTED:VALUE] suffix");
        for (const part of lines) expect(out).not.toContain(part);
      }
    }
  });

  test("a key above 16K is scrubbed and a 1 MB near miss stays fast", () => {
    const raw = randomBytes(15000).toString("base64");
    const wrapped = raw.match(/.{1,64}/g)!;
    const big = [HEADER(), ...wrapped, FOOTER()].join("\n");
    const bigOut = scrubSecretValuesOnlyWithFlag(`a ${big} b`).out;
    expect(bigOut).toBe("a [REDACTED:VALUE] b");
    expect(bigOut).not.toContain(raw.slice(0, 80));

    const h = HEADER();
    const nearMisses = [
      `${h}\n${"A".repeat(1024 * 1024)}`,
      `${h}\n${("A".repeat(64) + "\n").repeat(16000)}`,
      `${h}\n${"ordinary prose lines that are not base64. ".repeat(30000)}`,
      `prefix ${h} suffix ` + "word ".repeat(200000),
    ];
    const started = performance.now();
    for (const text of nearMisses) {
      const out = scrubStringWithFlag(text).out;
      expect(out).toContain("[REDACTED:VALUE]");
    }
    expect(performance.now() - started).toBeLessThan(1000);

    const sc = new StreamScrubber();
    const wrappedNoise = `${h}\n${("A".repeat(64) + "\n").repeat(4000)}`;
    const streamStarted = performance.now();
    let emitted = "";
    for (let k = 0; k < wrappedNoise.length; k += 256) emitted += sc.push(wrappedNoise.slice(k, k + 256));
    emitted += sc.flush();
    expect(emitted).toContain("[REDACTED:VALUE]");
    expect(emitted).not.toContain("A".repeat(16));
    expect(performance.now() - streamStarted).toBeLessThan(5000);
  });
});

import { expect, test } from "bun:test";
import { scrubStringLarge, scrubStringWithFlag } from "../src/core/scrub.ts";
import { scrubTranscriptItem } from "../src/core/transcript.ts";

const PW = ["hunter2", "horse"].join("");
const big = (text: string): string => `${"plain words. ".repeat(90_000)}\n${text}`;

const VIEWS: [string, (text: string) => string][] = [
  ["whole", (t) => scrubStringWithFlag(t).out],
  ["large", scrubStringLarge],
  ["over 1 MB", (t) => scrubStringWithFlag(big(t)).out.slice(big("").length)],
];

for (const [view, scrub] of VIEWS) {
  test(`a password field inside ordinary text is hidden, ${view}`, () => {
    expect(scrub(`the config is {"user":"bob","password":"${PW}"} for now`)).toBe(
      `the config is {"user":"bob","password":"[REDACTED]"} for now`,
    );
    expect(scrub(`conf.json:3:  "password": "${PW}",\nconf.json:4:  "port": 1`)).toBe(
      `conf.json:3:  "password": "[REDACTED]",\nconf.json:4:  "port": 1`,
    );
    expect(scrub(`got {"passwords": ["${PW}", "${PW}2"], "name": "x"} back`)).toBe(
      `got {"passwords": ["[REDACTED]", "[REDACTED]"], "name": "x"} back`,
    );
  });

  test(`a password cut off at the end of the text is hidden, ${view}`, () => {
    for (const cut of [`{"password":"${PW}`, `{"passwords":["ok","${PW}`, `{"password":{"value":"${PW}`]) {
      expect(scrub(`reply: ${cut}`)).not.toContain(PW);
      expect(scrub(cut)).not.toContain(PW);
    }
  });

  test(`a stray quote after an unclosed field does not hide a later password from the scan, ${view}`, () => {
    for (const open of ["{", "["]) {
      for (const stray of ['5" pipe', '"half', '"a" "b', "it's"]) {
        for (const tail of ["", ', "x": 1', "\nplain end", '\n"passwords": ["' + PW + '"]']) {
          expect(scrub(`a.json:3: "passwords": ${open}\n${stray}\n"password": "${PW}"${tail}`)).not.toContain(PW);
        }
      }
    }
  });

  test(`a stray quote inside a closed field does not hide a later password from the scan, ${view}`, () => {
    expect(scrub(`"passwords": {\n5" pipe\n"password": "${PW}" }\ndone "x" }`)).not.toContain(PW);
    expect(scrub(`{"passwords": {"\n"password": "${PW}""}`)).not.toContain(PW);
  });

  test(`a password next to a known key in the same field is hidden with it, ${view}`, () => {
    const key = ["sk-", "ant-api03-", "AbCdEfGh12".repeat(9)].join("");
    for (const text of [
      `note {"password":"${PW} then ${key}`,
      `x {"passwords":["${PW}","b", "${PW} ${key}`,
      `x {"password":"${PW} ${key} ${PW}"} end`,
      `{"password":"${PW} ${key}`,
      `{"passwords":["${PW}","b", ${key}`,
    ]) {
      const out = scrub(text);
      expect(out).not.toContain(PW);
      expect(out).not.toContain(key);
    }
  });

  test(`many nested fields before it do not uncover a password, ${view}`, () => {
    const nested = `${'"passwords":{'.repeat(40)}${"}".repeat(40)}`;
    const list = `"passwords": ["${"a".repeat(300)}", "${PW}"]`;
    expect(scrub(`x ${nested} ${list} end`)).not.toContain(PW);
    expect(scrub(`x ${'"passwords": {\n'.repeat(40)} ${list}\nplain end`)).toEndWith('"[REDACTED]", "[REDACTED]"]\nplain end');
    expect(scrub(`in this case "password": "${PW}" is set`)).toBe('in this case "password": "[REDACTED]" is set');
  });

  test(`ordinary text and code stay as they are, ${view}`, () => {
    for (const same of [
      `const kind = secret ? "password" : "text";\nconst next = "done";`,
      `switch (k) {\n  case "token": {\n    return "word";\n  }\n  case "password": return "x";\n}`,
      `limits: {"token": "count", "tokenCount": "3", "maxTokens": 4096}`,
      `He said "password" and then: "never mind".`,
      `a.json:3:  "passwords": {\nb.json:9:  plain line stays`,
    ]) {
      expect(scrub(same)).toBe(same);
    }
  });
}

test("hiding a password field does not report a leaked secret and is stable", () => {
  const first = scrubStringWithFlag(`got {"password":"${PW}"} back`);
  expect(first.matchedSecretValue).toBe(false);
  expect(scrubStringWithFlag(first.out).out).toBe(first.out);
});

test("a file the model reads keeps its text so edits still match", () => {
  const content = JSON.stringify({ path: "a.ts", content: `const body = {"password":"changeme"};` });
  const { item } = scrubTranscriptItem({ kind: "tool_result", toolCallId: "c1", ok: true, content });
  expect(item).toEqual({ kind: "tool_result", toolCallId: "c1", ok: true, content });
});

test("many open or nested lists in ordinary text are scanned quickly", () => {
  const started = performance.now();
  for (const piece of ['x "passwords": { ', 'x "passwords": [ "a", ', '"passwords":{"passwords":["a"]} ']) scrubStringWithFlag(`x ${piece.repeat(40_000)}`);
  scrubStringWithFlag(`x ${'"passwords":['.repeat(40_000)}${"]".repeat(40_000)}`);
  expect(performance.now() - started).toBeLessThan(5000);
});

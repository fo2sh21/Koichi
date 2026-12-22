import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readConfigFile } from "../src/config/operator.ts";
import { storeDbBlob } from "../src/core/db-blobs.ts";
import { appendEvent, openLog, readRun, scrubSecrets, startRun } from "../src/core/event-log.ts";
import {
  StreamScrubber,
  registerEnvSecrets,
  registerLoadedSecret,
  scrubStringWithFlag,
  scrubValueWithFlag,
} from "../src/core/scrub.ts";
import { containsSecretValue, storeBlob } from "../src/core/state-dir.ts";
import { ingestTranscriptItems, loadTranscriptItem, scrubTranscriptItem } from "../src/core/transcript.ts";

const j = (...parts: string[]) => parts.join("");
const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-scrub-m28c-"));
  dirs.push(dir);
  return dir;
}

describe("loaded secret registration and redaction", () => {
  test("20-char non-pattern value is redacted in transcript tool_result and refused by blob stores; 6-char value is ignored", () => {
    const secret20 = "m28cLoadedSecretVal2";
    expect(secret20.length).toBe(20);
    const short6 = "s6char";
    expect(short6.length).toBe(6);

    registerLoadedSecret(secret20);
    registerLoadedSecret(short6);
    registerLoadedSecret("seven77");

    const res = scrubTranscriptItem({
      kind: "tool_result",
      toolCallId: "call-1",
      ok: true,
      content: `before ${secret20} middle ${short6} seven77 after`,
    });
    expect(res.secretFound).toBe(true);
    expect(res.item.kind).toBe("tool_result");
    if (res.item.kind === "tool_result") {
      expect(res.item.content).toBe("before [REDACTED:VALUE] middle s6char seven77 after");
    }

    expect(scrubSecrets(`case ${secret20.toUpperCase()}`)).toBe(`case ${secret20.toUpperCase()}`);
    expect(containsSecretValue(`payload ${secret20}`)).toBe(true);
    expect(containsSecretValue(`payload ${short6} seven77`)).toBe(false);

    const stateDir = scratch();
    expect(() => storeBlob(stateDir, `leak ${secret20}`)).toThrow(/secret value/);
    const cleanRef = storeBlob(stateDir, `ok ${short6}`);
    expect(cleanRef).toMatch(/^[0-9a-f]{64}$/);

    const db = openLog(":memory:");
    try {
      expect(() => storeDbBlob(db, `db leak ${secret20}`)).toThrow(/secret value/);
      const okDbRef = storeDbBlob(db, `db ok ${short6}`);
      expect(okDbRef).toMatch(/^[0-9a-f]{64}$/);

      startRun(db, "r-loaded");
      const stored = ingestTranscriptItems(db, [
        {
          source: "tool",
          item: { kind: "tool_result", toolCallId: "c1", ok: true, content: `out ${secret20}` },
        },
      ]);
      expect(stored.secretFound).toBe(true);
      const loaded = loadTranscriptItem(db, stored.meta[0]!.blobRef);
      expect(loaded).toEqual({ kind: "tool_result", toolCallId: "c1", ok: true, content: "out [REDACTED:VALUE]" });
    } finally {
      db.close();
    }
  });

  test("registerLoadedSecret accepts 8-char values and ignores whitespace-only strings", () => {
    const exact8 = "eightChr";
    registerLoadedSecret(exact8);
    registerLoadedSecret("        ");
    expect(containsSecretValue(`x ${exact8} y`)).toBe(true);
    expect(scrubSecrets(`x ${exact8} y`)).toBe("x [REDACTED:VALUE] y");
    expect(scrubSecrets("a        b")).toBe("a        b");
  });

  test("config load registers provider apiKey and quota source token", () => {
    const dir = scratch();
    const cfgPath = join(dir, "config.json");
    const cfgApiKey = "cfgProviderApiKey9988";
    const cfgQuotaToken = "cfgQuotaSourceTok7766";
    writeFileSync(
      cfgPath,
      JSON.stringify({
        providers: { local: { baseUrl: "http://127.0.0.1:11434/v1", apiKey: cfgApiKey } },
        quota: { sources: { custom: { enabled: true, token: cfgQuotaToken } } },
      }),
      "utf8",
    );
    const loaded = readConfigFile(cfgPath);
    expect(loaded).not.toBeNull();
    expect(containsSecretValue(cfgApiKey)).toBe(true);
    expect(containsSecretValue(cfgQuotaToken)).toBe(true);
    expect(scrubSecrets(`k=${cfgApiKey} t=${cfgQuotaToken}`)).toBe("k=[REDACTED:VALUE] t=[REDACTED:VALUE]");
  });

  test("env registration picks _KEY/_TOKEN/_SECRET/_PASSWORD/PASSWORD and ignores FOO_TOKENIZER", () => {
    const tok = "m28cEnvTokVal_1111";
    const tokenizer = "m28cEnvTokzr_2222";
    const key = "m28cEnvKeyVal_3333";
    const sec = "m28cEnvSecVal_4444";
    const pwd = "m28cEnvPwdVal_5555";
    const rootPwd = "m28cRootPwd_6666";

    registerEnvSecrets({
      FOO_TOKEN: tok,
      FOO_TOKENIZER: tokenizer,
      BAR_KEY: key,
      BAZ_SECRET: sec,
      DB_PASSWORD: pwd,
      PASSWORD: rootPwd,
      SHORT_TOKEN: "tiny6",
    });

    expect(containsSecretValue(tok)).toBe(true);
    expect(containsSecretValue(key)).toBe(true);
    expect(containsSecretValue(sec)).toBe(true);
    expect(containsSecretValue(pwd)).toBe(true);
    expect(containsSecretValue(rootPwd)).toBe(true);
    expect(containsSecretValue(tokenizer)).toBe(false);
    expect(containsSecretValue("tiny6")).toBe(false);

    const subTok = "subprocEnvToken_998877";
    const subTokzr = "subprocTokenizer_998877";
    const script = [
      "import { scrubSecrets } from './src/core/event-log.ts';",
      `console.log(JSON.stringify({ a: scrubSecrets(${JSON.stringify(subTok)}), b: scrubSecrets(${JSON.stringify(subTokzr)}) }));`,
    ].join(" ");
    const proc = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, FOO_TOKEN: subTok, FOO_TOKENIZER: subTokzr },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const parsed = JSON.parse(proc.stdout.toString("utf8")) as { a: string; b: string };
    expect(parsed.a).toBe("[REDACTED:VALUE]");
    expect(parsed.b).toBe(subTokzr);
  });
});

describe("JSON leaf scrubbing", () => {
  test("redacts secret suffix leaves and keeps non-secret leaves", () => {
    const raw = '{"db_password":"hunter2","name":"x"}';
    const out = scrubSecrets(raw);
    expect(out).toBe('{"db_password":"[REDACTED]","name":"x"}');
  });

  test("matches all specified case-insensitive field suffixes and leaves non-suffix names alone", () => {
    const payload = JSON.stringify({
      userPassword: "p1",
      ALT_PASSWD: "p2",
      clientSecret: "p3",
      accessToken: "p4",
      myApiKey: "p5",
      service_api_key: "p6",
      aws_access_key: "p7",
      ssh_private_key: "p8",
      oauth_client_secret: "p9",
      Authorization: "Bearer xyz",
      session_Cookie: "c=1",
      tokenizer: "keep-me",
      secret_note: "keep-note",
      numericToken: 42,
      emptyFlag: false,
      absent: null,
    });
    const scrubbed = JSON.parse(scrubSecrets(payload) as string) as Record<string, unknown>;
    expect(scrubbed).toEqual({
      userPassword: "[REDACTED]",
      ALT_PASSWD: "[REDACTED]",
      clientSecret: "[REDACTED]",
      accessToken: "[REDACTED]",
      myApiKey: "[REDACTED]",
      service_api_key: "[REDACTED]",
      aws_access_key: "[REDACTED]",
      ssh_private_key: "[REDACTED]",
      oauth_client_secret: "[REDACTED]",
      Authorization: "[REDACTED]",
      session_Cookie: "[REDACTED]",
      tokenizer: "keep-me",
      secret_note: "keep-note",
      numericToken: 42,
      emptyFlag: false,
      absent: null,
    });
  });

  test("handles nested arrays, nested objects under secret fields, and value-scrubbed leaves", () => {
    const skVal = j("sk-", "aBcDeFgH12345678");
    const nested = JSON.stringify([
      { items: [{ db_password: "secret-value-1", title: "item-1" }, { note: `key=${skVal}` }] },
      { token: ["tok-a", "tok-b"], meta: { secret: "nested-sec", count: 3 } },
    ]);
    const res = scrubStringWithFlag(nested);
    expect(res.matchedSecretValue).toBe(true);
    expect(JSON.parse(res.out)).toEqual([
      { items: [{ db_password: "[REDACTED]", title: "item-1" }, { note: "key=[REDACTED:VALUE]" }] },
      { token: ["[REDACTED]", "[REDACTED]"], meta: { secret: "[REDACTED]", count: 3 } },
    ]);
  });

  test("leaves non-JSON strings starting with { or [ untouched and returns unchanged JSON byte-identical", () => {
    expect(scrubSecrets("{not valid json")).toBe("{not valid json");
    expect(scrubSecrets("  [also not valid")).toBe("  [also not valid");

    const skVal = j("sk-", "XyZ1234567890ab");
    expect(scrubSecrets(`{bad json ${skVal}`)).toBe("{bad json [REDACTED:VALUE]");

    const formatted = '{\n  "name": "alice",\n  "tokens": 12,\n  "items": [1, true, null]\n}';
    expect(scrubSecrets(formatted)).toBe(formatted);

    const alreadyRedacted = '{\n  "db_password": "[REDACTED]",\n  "name": "x"\n}';
    expect(scrubSecrets(alreadyRedacted)).toBe(alreadyRedacted);

    const jsonWithHome = JSON.stringify({ abs: join(homedir(), "AppData", "Local", "Temp", "sample.txt") });
    expect(scrubSecrets(jsonWithHome)).toBe(scrubValueWithFlag(jsonWithHome).out);
  });

  test("handles > 1 MB JSON strings via value scrub and preserves __proto__ keys safely", () => {
    const skVal = j("sk-", "Oversize12345678");
    const huge = `{"db_password":"hunter2","note":"${skVal}","pad":"${"a".repeat(1_050_000)}"}`;
    const hugeOut = scrubSecrets(huge) as string;
    expect(hugeOut).not.toContain(skVal);
    expect(hugeOut).toContain("[REDACTED:VALUE]");
    expect(hugeOut).toContain('"db_password":"[REDACTED]"');

    const withProto = '{"__proto__":{"db_password":"hunter2"},"ok":"v"}';
    expect(scrubSecrets(withProto)).toBe('{"__proto__":{"db_password":"[REDACTED]"},"ok":"v"}');
  });

  test("preserves existing object-key rule and emits secret.suspect for loaded values", () => {
    const loadedVal = "m28cEventLogLoadedKey9";
    registerLoadedSecret(loadedVal);
    const db = openLog(":memory:");
    try {
      startRun(db, "r-json-obj");
      appendEvent(db, "r-json-obj", "tool.result", { tokens: 100, text: `got ${loadedVal}` }, { actor: "tool" });
      const events = readRun(db, "r-json-obj");
      expect(events.map((e) => e.kind)).toEqual(["tool.result", "secret.suspect"]);
      expect(JSON.parse(events[0]!.payload)).toEqual({ tokens: 100, text: "got [REDACTED:VALUE]" });
    } finally {
      db.close();
    }
  });
});

describe("StreamScrubber", () => {
  test("a registered secret split at every possible offset across two chunks never leaks", () => {
    const secret = "m28cStreamSecret_OffsetCheck_24";
    registerLoadedSecret(secret);
    const fullText = `prefix text before ${secret} and suffix text after`;
    const expected = scrubSecrets(fullText) as string;
    expect(expected).not.toContain(secret);

    for (let split = 0; split <= fullText.length; split++) {
      const scrubber = new StreamScrubber();
      const c1 = scrubber.push(fullText.slice(0, split));
      const c2 = scrubber.push(fullText.slice(split));
      const c3 = scrubber.flush();
      expect(c1).not.toContain(secret);
      expect(c2).not.toContain(secret);
      expect(c3).not.toContain(secret);
      expect(c1 + c2 + c3).toBe(expected);
    }
  });

  test("a long registered secret (> 128 chars) split at every offset across two chunks never leaks", () => {
    const longSecret = "m28cLongSecret_" + "Z".repeat(145);
    registerLoadedSecret(longSecret);
    const fullText = `head ${longSecret} tail`;
    const expected = scrubSecrets(fullText) as string;
    expect(expected).toBe("head [REDACTED:VALUE] tail");

    for (let split = 0; split <= fullText.length; split++) {
      const scrubber = new StreamScrubber();
      const c1 = scrubber.push(fullText.slice(0, split));
      const c2 = scrubber.push(fullText.slice(split));
      const c3 = scrubber.flush();
      expect(c1).not.toContain(longSecret);
      expect(c2).not.toContain(longSecret);
      expect(c3).not.toContain(longSecret);
      expect(c1 + c2 + c3).toBe(expected);
    }
  });

  test("concatenated output equals one-shot scrub across fixed arbitrary chunkings", () => {
    const regSec = "m28cStreamFixedChunkSecret";
    registerLoadedSecret(regSec);
    const skTok = j("sk-", "StreamRegexToken12345");
    const nonBoundarySkTok = j("sk-", "NoBoundaryToken998877");
    const longSkTok = j("sk-", "L".repeat(160));
    const npmTok = j("npm_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    const home = homedir();

    const fullText = [
      `Start ${regSec} mid `,
      `regex=${skTok} `,
      `nonboundary=my${nonBoundarySkTok} `,
      `npmMatch=${npmTok} npmNonMatch=${npmTok}B `,
      `long=${longSkTok} `,
      `home=${home}/project/file.txt `,
      "emoji=😀😀😀 ",
      "end ".repeat(45),
      regSec,
    ].join("");
    const expected = scrubSecrets(fullText) as string;

    const chunkings: readonly number[][] = [
      [1],
      [2, 3, 5, 7, 11],
      [13, 29, 47, 127, 128, 129, 17, 4],
      [64, 1, 150, 3, 200, 19],
      [fullText.length],
    ];

    for (const pattern of chunkings) {
      const scrubber = new StreamScrubber();
      let out = "";
      let idx = 0;
      let step = 0;
      while (idx < fullText.length) {
        const size = pattern[step % pattern.length]!;
        out += scrubber.push(fullText.slice(idx, idx + size));
        idx += size;
        step++;
      }
      out += scrubber.flush();
      expect(out).toBe(expected);
      expect(out).not.toContain(regSec);
      expect(out).not.toContain(skTok);
      expect(out).not.toContain(longSkTok);
    }
  });
});

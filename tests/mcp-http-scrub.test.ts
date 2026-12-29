import { describe, expect, test } from "bun:test";
import { parseMcpConfig, registerMcpConfigSecrets, registerMcpEntrySecrets } from "../src/config/mcp.ts";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { buildHeaders, cleanHttpText } from "../src/mcp/http-helpers.ts";

function parseServer(raw: Record<string, unknown>, layer: "user" | "project" | "local" = "user") {
  const parsed = parseMcpConfig("config.json", { servers: { remote: raw } }, [], layer);
  expect(parsed.errors).toEqual([]);
  return parsed.servers[0]!;
}

function hidden(text: string, value: string): boolean {
  const out = scrubStringWithFlag(text).out;
  return !out.includes(value) && out.includes("[REDACTED:VALUE]");
}

describe("scrubber values from headers and addresses", () => {
  test("teaches literal and filled header values and query values", () => {
    const literal = ["HeaderLiteral", "Value", "918273645"].join("-");
    const filledVar = ["TemplateSource", "Value", "827364551"].join("-");
    const authPart = ["BearerPart", "Value", "736455182"].join("-");
    const queryPlain = ["QueryPlain", "Value", "645182736"].join("-");
    const queryEncoded = ["Query Encoded", "Value", "55182736"].join("-");
    const entry = parseServer({
      url: `https://example.test/mcp?key=${queryPlain}&q=${encodeURIComponent(queryEncoded)}&flag=BareQuery${"78123456"}`,
      headers: {
        "X-Literal": literal,
        "X-Template": `pre-${"${MY_HEADER_VAR}"}-post`,
        authorization: `Bearer ${authPart}`,
      },
    });
    registerMcpEntrySecrets(entry, { MY_HEADER_VAR: filledVar });
    expect(hidden(`text ${literal} text`, literal)).toBe(true);
    expect(hidden(`text pre-${filledVar}-post text`, `pre-${filledVar}-post`)).toBe(true);
    expect(hidden(`text ${filledVar} text`, filledVar)).toBe(true);
    expect(hidden(`text Bearer ${authPart} text`, `Bearer ${authPart}`)).toBe(true);
    expect(hidden(`text ${authPart} text`, authPart)).toBe(true);
    expect(hidden(`text ${queryPlain} text`, queryPlain)).toBe(true);
    expect(hidden(`text ${queryEncoded} text`, queryEncoded)).toBe(true);
    expect(hidden(`text BareQuery${"78123456"} text`, `BareQuery${"78123456"}`)).toBe(true);
  });

  test("teaches bare query parts and fragments, raw and decoded", () => {
    const bare = ["BareQuery", "Secret", "12345678"].join("");
    const fragPlain = ["Frag", "Secret", "87654321"].join(" ");
    const fragEncoded = encodeURIComponent(fragPlain);
    const entry = parseServer({ url: `https://example.test/mcp?${bare}&x=1#${fragEncoded}` });
    registerMcpEntrySecrets(entry, {});
    expect(hidden(`text ${bare} text`, bare)).toBe(true);
    expect(hidden(`text ${fragEncoded} text`, fragEncoded)).toBe(true);
    expect(hidden(`text ${fragPlain} text`, fragPlain)).toBe(true);
    expect(scrubStringWithFlag("ordinary words stay readable").out).toBe("ordinary words stay readable");
  });

  test("teaches every decoded form of a multi-encoded query value and stops at malformed input", () => {
    const inner = "rt double value 4455";
    const once = encodeURIComponent(inner);
    const twice = encodeURIComponent(once);
    const malformed = "%E0%A4%A";
    const entry = parseServer({ url: `https://example.test/mcp?k=${twice}&bad=${malformed}` });
    registerMcpEntrySecrets(entry, {});
    expect(hidden(`text ${inner} text`, inner)).toBe(true);
    expect(hidden(`text ${once} text`, once)).toBe(true);
    expect(hidden(`text ${twice} text`, twice)).toBe(true);
    expect(hidden(`text ${malformed} text`, malformed)).toBe(true);
    expect(scrubStringWithFlag("ordinary words stay readable").out).toBe("ordinary words stay readable");
  });

  test("teaches scheme parts for any header, Basic user and password, but never the scheme word", () => {
    const user = "rtuser";
    const password = "rtpass987654";
    const basicPayload = Buffer.from(`${user}:${password}`, "utf8").toString("base64");
    const tokenPart = ["ProxyTok", "5566778899"].join("-");
    const entry = parseServer({
      url: "https://example.test/mcp",
      headers: {
        "Proxy-Authorization": `Basic ${basicPayload}`,
        "X-Auth": `Token ${tokenPart}`,
        "X-Plain": "singlewordsecret99",
        "User-Agent": "Mozilla Firefox",
      },
    });
    registerMcpEntrySecrets(entry, {});
    for (const value of [basicPayload, `${user}:${password}`, password, tokenPart, "singlewordsecret99"]) {
      expect(hidden(`text ${value} text`, value)).toBe(true);
    }
    expect(scrubStringWithFlag("Basic Token Firefox Mozilla stay").out).toBe("Basic Token Firefox Mozilla stay");
    const built = buildHeaders(entry.item, {});
    for (const value of [basicPayload, `${user}:${password}`, password, tokenPart]) {
      expect(built.secretValues).toContain(value);
    }
    expect(built.secretValues).not.toContain("Basic");
    expect(built.secretValues).not.toContain("Token");
    expect(built.secretValues).not.toContain("Mozilla");
  });

  test("cleanHttpText strips query values of four or more characters, also decoded", () => {
    const short = "s3cr7";
    const deep = "deep value 4455";
    const url = new URL(`https://example.test/mcp?key=${short}&q=${encodeURIComponent(encodeURIComponent(deep))}`);
    const out = cleanHttpText(`bad ${short} and ${deep} rejected`, url, new Set(), 500);
    expect(out).not.toContain(short);
    expect(out).not.toContain(deep);
    expect(out).toContain("bad");
    expect(out).toContain("rejected");
    const legit = cleanHttpText("ordinary message ok", new URL("https://example.test/mcp?x=1"), new Set(), 500);
    expect(legit).toBe("ordinary message ok");
  });

  test("cleanHttpText strips fragment secrets when the URL has no query string", () => {
    const fragment = ["Rt2", "FragErr", "99887766"].join("");
    const url = new URL(`https://example.test/mcp#${fragment}`);
    const out = cleanHttpText(`bad url ${url.href} or ${fragment}`, url, new Set(), 500);
    expect(out).not.toContain(fragment);
    expect(out).toContain("https://example.test/mcp");
    expect(out).toContain("bad");
  });

  test("a short header value is left alone, matching the env rule", () => {
    const entry = parseServer({ url: "https://example.test/mcp", headers: { "X-Short": "abc1234" } });
    registerMcpEntrySecrets(entry, {});
    expect(scrubStringWithFlag("plain abc1234 text").out).toBe("plain abc1234 text");
  });

  test("teaches Basic missing halves, Cookie and name=value header values but not ordinary headers", () => {
    const emptyUserSecret = ["Rt2", "BasicEmptyUser", "99"].join("");
    const emptyPassSecret = ["Rt2", "BasicEmptyPass", "88"].join("");
    const cookieSecret = ["Rt2", "CookieValue", "7766"].join("");
    const eqSecret = ["Rt2", "EqValue", "6655"].join("");
    const basicEmptyUser = Buffer.from(`:${emptyUserSecret}`, "utf8").toString("base64");
    const basicEmptyPass = Buffer.from(`${emptyPassSecret}:`, "utf8").toString("base64");
    const entry = parseServer({
      url: "https://example.test/mcp",
      headers: {
        Authorization: `Basic ${basicEmptyUser}`,
        "Proxy-Authorization": `Basic ${basicEmptyPass}`,
        Cookie: `session=${cookieSecret}; theme=dark`,
        "X-Auth": `token=${eqSecret}`,
        Accept: "text/html;q=0.9, application/json",
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "max-age=31536000, no-cache",
        Prefer: "respond-async, wait=100",
      },
    });
    registerMcpEntrySecrets(entry, {});
    for (const secret of [emptyUserSecret, emptyPassSecret, cookieSecret, eqSecret]) {
      expect(hidden(`text ${secret} text`, secret)).toBe(true);
    }
    const built = buildHeaders(entry.item, {});
    for (const part of [emptyUserSecret, emptyPassSecret, cookieSecret, eqSecret]) {
      expect(built.secretValues).toContain(part);
    }
    const ordinary = "application/json charset=utf-8 max-age=31536000 no-cache respond-async wait=100 text/html q=0.9";
    expect(scrubStringWithFlag(ordinary).out).toBe(ordinary);
    expect(built.secretValues).not.toContain("application/json");
    expect(built.secretValues).not.toContain("charset=utf-8");
    expect(built.secretValues).not.toContain("max-age=31536000");
    expect(built.secretValues).not.toContain("respond-async");
    expect(built.secretValues).not.toContain("wait=100");
  });

  test("user servers always qualify; project and local ones only once approved", () => {
    for (const layer of ["user", "project", "local"] as const) {
      const marker = ["ScrubRule", layer, "number", "918273"].join("-");
      const entry = parseServer({ url: "https://example.test/mcp", headers: { "X-Rule": marker } }, layer);
      const unapproved = parseMcpConfig("config.json", { servers: { remote: { url: "https://example.test/mcp", headers: { "X-Rule": marker } } } }, [], layer);
      if (layer === "user") {
        registerMcpConfigSecrets(unapproved, {});
        expect(hidden(`text ${marker} text`, marker)).toBe(true);
        continue;
      }
      registerMcpConfigSecrets(unapproved, {}, () => false);
      expect(scrubStringWithFlag(`plain ${marker} text`).out).toBe(`plain ${marker} text`);
      registerMcpConfigSecrets({ ...unapproved, servers: [entry] }, {}, () => true);
      expect(hidden(`text ${marker} text`, marker)).toBe(true);
    }
  });

  test("query values of an unapproved project server are not taught either", () => {
    const marker = ["ProjectQuery", "Value", "849201"].join("-");
    const parsed = parseMcpConfig(
      "config.json",
      { servers: { remote: { url: `https://example.test/mcp?key=${marker}` } } },
      [],
      "project",
    );
    expect(parsed.errors).toEqual([]);
    registerMcpConfigSecrets(parsed, {}, () => false);
    expect(scrubStringWithFlag(`plain ${marker} text`).out).toBe(`plain ${marker} text`);
  });
});

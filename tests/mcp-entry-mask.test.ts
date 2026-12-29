import { describe, expect, test } from "bun:test";
import { mcpEntryMasker } from "../src/mcp/entry-text.ts";
import { outsideItem } from "../src/outside/item.ts";

describe("mcpEntryMasker hides configured values in display text", () => {
  test("masks env, header, Authorization scheme payload and url query values", () => {
    const authValue = "AuthValue-55667788";
    const headerLiteral = "HeaderLiteral-99001122";
    const queryRaw = "QueryValue+WithSpace-3344";
    const queryPercent = "PercentValue%2FMore-5566";
    const entry = {
      item: outsideItem(
        "mcp-server",
        "api",
        {
          url: `https://api.example.test/mcp?key=${queryRaw}&label=${queryPercent}&empty=`,
          headers: {
            Authorization: "Bearer ${API_KEY}",
            "X-Literal": headerLiteral,
          },
        },
        { layer: "project", definedIn: ".koichi/config.json", projectRoot: "/tmp/project" },
      ),
    };
    const mask = mcpEntryMasker(entry, { API_KEY: authValue });
    const source = [
      `auth ${authValue}`,
      `literal header ${headerLiteral}`,
      `raw query ${queryRaw}`,
      `decoded query ${decodeURIComponent(queryRaw.replace(/\+/g, " "))}`,
      `percent query ${decodeURIComponent(queryPercent)}`,
    ].join(" ");
    const masked = mask(source);
    expect(masked).toContain("[REDACTED:VALUE]");
    for (const value of [
      authValue,
      headerLiteral,
      queryRaw,
      "QueryValue WithSpace-3344",
      "PercentValue/More-5566",
    ]) {
      expect(masked).not.toContain(value);
    }
    expect(mask("ordinary words stay readable")).toBe("ordinary words stay readable");
    expect(mask("a Bearer word stays readable")).toBe("a Bearer word stays readable");
  });

  test("a literal Authorization header masks the part after the scheme too", () => {
    const literal = "LiteralAuth-33445566";
    const entry = {
      item: outsideItem(
        "mcp-server",
        "api",
        { url: "https://api.example.test/mcp", headers: { Authorization: `Bearer ${literal}` } },
        { layer: "project", definedIn: ".koichi/config.json", projectRoot: "/tmp/project" },
      ),
    };
    const mask = mcpEntryMasker(entry);
    expect(mask(`sent ${literal} now`)).not.toContain(literal);
    expect(mask(`sent Bearer ${literal} now`)).not.toContain(literal);
    expect(mask("ordinary words stay readable")).toBe("ordinary words stay readable");
  });

  test("referenced and composed header values are masked without hiding unrelated text", () => {
    const supplied = "Supplied-77889900";
    const entry = {
      item: outsideItem(
        "mcp-server",
        "api",
        { url: "https://api.example.test/mcp?mode=full", headers: { "X-Note": "prefix-${NOTE}-suffix" } },
        { layer: "project", definedIn: ".koichi/config.json", projectRoot: "/tmp/project" },
      ),
    };
    const mask = mcpEntryMasker(entry, { NOTE: supplied });
    const masked = mask(`prefix-${supplied}-suffix and mode=full`);
    expect(masked).not.toContain(supplied);
    expect(mask("ordinary words stay readable")).toBe("ordinary words stay readable");
    expect(mask("nothing hidden here")).toBe("nothing hidden here");
  });

  test("masks bare query parts and fragments, raw and decoded", () => {
    const bare = ["BarePart", "Mask", "1234"].join("-");
    const fragPlain = "Frag Mask Value";
    const fragEncoded = encodeURIComponent(fragPlain);
    const entry = {
      item: outsideItem(
        "mcp-server",
        "api",
        { url: `https://api.example.test/mcp?${bare}#${fragEncoded}` },
        { layer: "project", definedIn: ".koichi/config.json", projectRoot: "/tmp/project" },
      ),
    };
    const mask = mcpEntryMasker(entry);
    for (const value of [bare, fragEncoded, fragPlain]) {
      expect(mask(`seen ${value} here`)).not.toContain(value);
    }
    expect(mask("ordinary words stay readable")).toBe("ordinary words stay readable");
  });

  test("masks every decoded form of a multi-encoded query value", () => {
    const inner = "double mask value";
    const once = encodeURIComponent(inner);
    const twice = encodeURIComponent(once);
    const entry = {
      item: outsideItem(
        "mcp-server",
        "api",
        { url: `https://api.example.test/mcp?k=${twice}` },
        { layer: "project", definedIn: ".koichi/config.json", projectRoot: "/tmp/project" },
      ),
    };
    const mask = mcpEntryMasker(entry);
    for (const value of [inner, once, twice]) expect(mask(`seen ${value} here`)).not.toContain(value);
    expect(mask("ordinary words stay readable")).toBe("ordinary words stay readable");
  });

  test("masks scheme parts and Basic credentials for any header without masking the scheme word", () => {
    const password = "MaskPass987654";
    const basicPayload = Buffer.from(`maskuser:${password}`, "utf8").toString("base64");
    const tokenPart = "MaskToken-5566778899";
    const templatePart = "TemplateToken-1122334455";
    const entry = {
      item: outsideItem(
        "mcp-server",
        "api",
        {
          url: "https://api.example.test/mcp",
          headers: {
            "Proxy-Authorization": `Basic ${basicPayload}`,
            "X-Auth": `Token ${tokenPart}`,
            "X-Template": "Token ${MASK_TEMPLATE_VAR}",
          },
        },
        { layer: "project", definedIn: ".koichi/config.json", projectRoot: "/tmp/project" },
      ),
    };
    const mask = mcpEntryMasker(entry, { MASK_TEMPLATE_VAR: templatePart });
    for (const value of [basicPayload, `maskuser:${password}`, password, tokenPart, templatePart]) {
      expect(mask(`seen ${value} here`)).not.toContain(value);
    }
    expect(mask("Basic and Token words stay")).toBe("Basic and Token words stay");
  });

  test("masks Basic missing halves, Cookie and name=value header values without masking ordinary headers", () => {
    const userSecret = ["Rt2", "MaskUser", "1234"].join("");
    const passSecret = ["Rt2", "MaskPass", "5678"].join("");
    const cookieSecret = ["Rt2", "MaskCookie", "9012"].join("");
    const eqSecret = ["Rt2", "MaskEq", "3456"].join("");
    const emptyUser = Buffer.from(`:${userSecret}`, "utf8").toString("base64");
    const emptyPass = Buffer.from(`${passSecret}:`, "utf8").toString("base64");
    const entry = {
      item: outsideItem(
        "mcp-server",
        "api",
        {
          url: "https://api.example.test/mcp",
          headers: {
            Authorization: `Basic ${emptyUser}`,
            "Proxy-Authorization": `Basic ${emptyPass}`,
            Cookie: `session=${cookieSecret}; theme=dark`,
            "X-Auth": `token=${eqSecret}`,
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "max-age=31536000, no-cache",
            Prefer: "respond-async, wait=100",
          },
        },
        { layer: "project", definedIn: ".koichi/config.json", projectRoot: "/tmp/project" },
      ),
    };
    const mask = mcpEntryMasker(entry);
    const source = `seen ${userSecret} and ${passSecret} and ${cookieSecret} and ${eqSecret} here`;
    const masked = mask(source);
    for (const value of [userSecret, passSecret, cookieSecret, eqSecret]) expect(masked).not.toContain(value);
    expect(masked).toContain("[REDACTED:VALUE]");
    for (const text of ["application/json", "charset=utf-8", "max-age=31536000", "no-cache", "respond-async", "wait=100", "text/html"]) {
      expect(mask(text)).toBe(text);
    }
  });

  test("masks the literal part of an Authorization template when a referenced variable is unset", () => {
    const literal = ["Rt2", "AuthLitSecret", "8844"].join("");
    const unset = "RT2_UNSET_VAR_XYZ";
    const entry = {
      item: outsideItem(
        "mcp-server",
        "api",
        {
          url: "https://api.example.test/mcp",
          headers: { Authorization: `Bearer ${literal}-\${${unset}}` },
        },
        { layer: "project", definedIn: ".koichi/config.json", projectRoot: "/tmp/project" },
      ),
    };
    const mask = mcpEntryMasker(entry, {});
    expect(mask(`leaked ${literal} here`)).toBe("leaked [REDACTED:VALUE] here");
    expect(mask("a Bearer word stays readable")).toBe("a Bearer word stays readable");
  });

  test("env values of a command server stay masked", () => {
    const supplied = "Supplied-Env-77889900";
    const entry = {
      item: outsideItem(
        "mcp-server",
        "local",
        { command: process.execPath, env: { PLAIN: "PlainValue-123456", NOTE: "${NOTE}", BOTH: "pre-${NOTE}-post" } },
        { layer: "project", definedIn: ".koichi/config.json", projectRoot: "/tmp/project" },
      ),
    };
    const mask = mcpEntryMasker(entry, { NOTE: supplied });
    const masked = mask(`PlainValue-123456 and ${supplied} and pre-${supplied}-post`);
    expect(masked).not.toContain("PlainValue-123456");
    expect(masked).not.toContain(supplied);
    expect(mask("nothing hidden here")).toBe("nothing hidden here");
  });
});

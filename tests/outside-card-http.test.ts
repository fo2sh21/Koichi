import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem, type OutsideItem } from "../src/outside/item.ts";

const HTTP_LAST_LINE = "Koichi sends it what the model gives to its tools, and cannot check the code that runs there.";
let base: string;
let approvals: OutsideApprovals;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-card-http-")));
  approvals = new OutsideApprovals(join(base, "state"));
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

function remote(url: string, headers: Record<string, string> = {}): OutsideItem {
  return outsideItem("mcp-server", "remote", { url, ...(Object.keys(headers).length ? { headers } : {}) }, { layer: "user", definedIn: "config.json" });
}

function cardLines(url: string, headers: Record<string, string> = {}): readonly string[] {
  return itemCard(remote(url, headers), approvals, { projectRoot: base }).lines;
}

describe("the card of a server with an address shows its host first", () => {
  test("shows Host: before Address: and says what is sent and what cannot be checked", () => {
    const lines = cardLines("https://example.com/mcp");
    const hostAt = lines.findIndex((line) => line.startsWith("Host:"));
    const addressAt = lines.findIndex((line) => line.startsWith("Address:"));
    expect(hostAt).toBeGreaterThanOrEqual(0);
    expect(addressAt).toBe(hostAt + 1);
    expect(lines[hostAt]).toBe("Host: example.com");
    expect(lines[addressAt]).toBe("Address: https://example.com/mcp");
    expect(lines.at(-1)).toBe(HTTP_LAST_LINE);
    expect(lines.filter((line) => line.startsWith("Host:"))).toHaveLength(1);
  });

  test("shows the port only when it is not the default for the scheme", () => {
    expect(cardLines("https://example.com:443/mcp")).toContain("Host: example.com");
    expect(cardLines("https://example.com:8443/mcp")).toContain("Host: example.com:8443");
    expect(cardLines("http://localhost/mcp")).toContain("Host: localhost");
    expect(cardLines("http://localhost:3000/mcp")).toContain("Host: localhost:3000");
    expect(cardLines("http://127.0.0.1:80/mcp")).toContain("Host: 127.0.0.1");
    expect(cardLines("http://127.0.0.1:8080/mcp")).toContain("Host: 127.0.0.1:8080");
  });

  test("shows an internationalised name in its xn-- form so a look-alike is visible", () => {
    const umlaut = cardLines("https://bücher.example/mcp").join("\n");
    expect(umlaut).toContain("Host: xn--bcher-kva.example");
    expect(umlaut).toContain("Address: https://xn--bcher-kva.example/mcp");
    expect(umlaut).not.toContain("bücher");

    const latin = cardLines("https://apple.com/mcp");
    expect(latin).toContain("Host: apple.com");
    const cyrillic = cardLines("https://аpple.com/mcp");
    expect(cyrillic).toContain("Host: xn--pple-43d.com");
    expect(cyrillic.some((line) => line === "Host: apple.com")).toBe(false);
  });

  test("hides a host that repeats a configured value and keeps the warning beside it", () => {
    const hiddenHost = ["private", "host", "example"].join(".");
    const lines = cardLines(`https://${hiddenHost}/mcp`, { Authorization: hiddenHost });
    const hostAt = lines.findIndex((line) => line.startsWith("Host:"));
    expect(lines[hostAt]).toBe("Host: value hidden");
    expect(lines[hostAt + 1]).toStartWith("Warning: part of this is hidden");
    expect(lines.join("\n")).not.toContain(hiddenHost);
  });

  test("hides a bare query part and the fragment on the card without changing the hash", () => {
    const bare = ["Bare", "Query", "88776655"].join("");
    const fragment = ["Frag", "Part", "44332211"].join("");
    const item = remote(`https://example.com/mcp?key=plainval&${bare}#${fragment}`);
    const lines = itemCard(item, approvals, { projectRoot: base }).lines;
    const address = lines.find((line) => line.startsWith("Address:"))!;
    expect(address).toBe("Address: https://example.com/mcp?key=value hidden&value hidden#value hidden");
    expect(address).not.toContain(bare);
    expect(address).not.toContain(fragment);
    expect(address).not.toContain("plainval");
    const card = itemCard(item, approvals, { projectRoot: base });
    expect(card.hash).toBe(inspectItem(item, { projectRoot: base }).hash);
  });

  test("hides address query and fragment values wherever they appear on the card", () => {
    const queryPlain = ["Rt2", "CardProjQ", "11223344"].join(" ");
    const queryEncoded = encodeURIComponent(queryPlain);
    const fragment = ["Rt2", "CardProjF", "55667788"].join("");
    const item = outsideItem(
      "mcp-server",
      "cardproj",
      {
        url: `https://example.test/mcp?k=${queryEncoded}#${fragment}`,
        note: `mirror ${queryPlain} and ${queryEncoded} and ${fragment}`,
      },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot: base },
    );
    const card = itemCard(item, approvals, { projectRoot: base });
    const text = card.lines.join("\n");
    expect(text).not.toContain(queryPlain);
    expect(text).not.toContain(queryEncoded);
    expect(text).not.toContain(fragment);
    expect(text).toContain("Host: example.test");
    expect(card.lines.find((line) => line.startsWith("Address:"))).toBe("Address: https://example.test/mcp?k=value hidden#value hidden");
    const setting = card.lines.find((line) => line.startsWith("Setting:"))!;
    expect(setting).toContain("mirror");
    expect(setting).toContain("value hidden");
  });

  test("a crafted item with an unparsable address still shows its address and last line", () => {
    const good = remote("https://example.com/mcp");
    const broken: OutsideItem = { ...good, run: { type: "http", url: "not a url" } };
    const lines = itemCard(broken, approvals, { projectRoot: base }).lines;
    expect(lines.some((line) => line === "Host: not a url")).toBe(false);
    expect(lines).toContain("Address: not a url");
    expect(lines.at(-1)).toBe(HTTP_LAST_LINE);
  });
});

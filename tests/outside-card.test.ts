import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { itemCard, plainLine } from "../src/outside/card.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
let project: string;
let approvals: OutsideApprovals;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-card-")));
  project = join(base, "proj");
  mkdirSync(project);
  writeFileSync(join(project, "server.js"), "1");
  approvals = new OutsideApprovals(join(base, "state"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function server(name: string, raw: Record<string, unknown>) {
  return outsideItem("mcp-server", name, raw, { layer: "project", definedIn: join(project, ".koichi", "config.json"), projectRoot: project });
}
const card = (item: ReturnType<typeof server>) => itemCard(item, approvals, { projectRoot: project });

describe("the approval card", () => {
  test("shows the whole command and names, and never a configured value", () => {
    const long = "x".repeat(5000);
    const hidden = ["very", "private", "value"].join("-");
    const got = card(server("docs", { command: "node", args: ["./server.js", "two words", long], env: { API_KEY: hidden, REGION: "${MY_REGION}" }, startSeconds: 4 }));
    const text = got.lines.join("\n");
    expect(got.state).toBe("new");
    expect(got.lines).toContain(`Command: node ./server.js "two words" ${long}`);
    expect(text).toContain(".koichi");
    expect(text).toContain("this project");
    expect(text).toContain("API_KEY (value hidden)");
    expect(text).toContain("REGION (from your MY_REGION)");
    expect(text).toContain("Setting: startSeconds = 4");
    expect(text).toContain("runs with your full rights");
    expect(text).not.toContain(hidden);
  });

  test("a mixed value says it includes own text as well as the reference", () => {
    const got = card(
      server("app", {
        command: "node",
        args: ["./server.js"],
        env: {
          API_URL: "https://x/?k=${MY_KEY}",
          OTHER_URL: "${OTHER_KEY}",
          PLAIN: "hidden-text",
        },
      }),
    );
    const line = got.lines.find((entry) => entry.startsWith("Variables:"))!;
    expect(line).toContain("API_URL (own text using your MY_KEY; value hidden)");
    expect(line).not.toContain("API_URL (from your MY_KEY)");
    expect(line).not.toContain("https://x");
    expect(line).not.toContain("hidden-text");
    expect(line).toContain("OTHER_URL (from your OTHER_KEY)");
    expect(line).toContain("PLAIN (value hidden)");
  });

  test("configured values never appear on the card, even encoded or inside other fields", () => {
    const envSecret = ["env", "priv", "token", "9876"].join("-");
    const hdrSecret = ["hdr", "priv", "token", "5432"].join("-");
    const odd = ["odd", "?/+=", "&"].join("");
    const deep = ["deep", "nested", "secret"].join("-");
    const forms = [
      envSecret,
      hdrSecret,
      odd,
      Buffer.from(envSecret).toString("base64"),
      Buffer.from(envSecret).toString("base64url"),
      Buffer.from(odd).toString("base64"),
      Buffer.from(odd).toString("base64url"),
      encodeURIComponent(odd),
      encodeURIComponent(odd).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    ];
    const got = card(
      outsideItem(
        "mcp-server",
        "leaky",
        {
          command: "node",
          args: [
            "./server.js",
            `--token=${envSecret}`,
            `--b64=${Buffer.from(envSecret).toString("base64")}`,
            `--odd=${encodeURIComponent(odd)}`,
            `--odd2=${Buffer.from(odd).toString("base64url")}`,
          ],
          url: undefined,
          env: { API_KEY: envSecret, ODD_KEY: odd },
          note: envSecret,
          Headers: { Authorization: hdrSecret },
          nested: { deep: { apiKey: deep } },
        },
        { layer: "project", definedIn: ".koichi/config.json", projectRoot: project },
      ),
    );
    const text = got.lines.join("\n");
    for (const form of forms) expect(text).not.toContain(form);
    expect(text).not.toContain(deep);
    expect(text).toContain("Setting: Headers = {\"Authorization\":\"value hidden\"}");
    expect(text).toContain("value hidden");
  });

  test("short values mask only whole arguments and x=value parts; references stay visible", () => {
    const secret = ["k", "9", "x"].join("");
    const got = card(
      server("short", {
        command: "node",
        args: ["./server.js", secret, `--x=${secret}`, `prefix-${secret}`, "--auth=Bearer ${MY_KEY}"],
        env: { SHORT_KEY: secret, AUTH: "Bearer ${MY_KEY}" },
      }),
    );
    const text = got.lines.join("\n");
    expect(text).not.toContain(`"--x=${secret}"`);
    expect(text).not.toContain(` "${secret}"`);
    expect(text).toContain(`prefix-${secret}`);
    expect(text).toContain("MY_KEY");
    expect(text).toContain("value hidden");
    expect(text).not.toContain("Bearer");
  });

  test("an address hides credentials and query values", () => {
    const secret = ["query", "private", "value"].join("-");
    const item = server("remote-secret", { url: `https://example.com/mcp?key=${secret}`, headers: { Authorization: secret } });
    const crafted = { ...item, run: { type: "http" as const, url: "https://user:pass@example.com/mcp?key=plain" } };
    const text = card(crafted).lines.join("\n");
    expect(text).toContain("Address: https://…@example.com/mcp?key=value hidden");
    expect(text).not.toContain("user");
    expect(text).not.toContain("pass");
    expect(text).not.toContain(secret);
    expect(text).not.toContain("plain");

    const passwordOnly = { ...item, run: { type: "http" as const, url: "https://:pass@example.com/mcp" } };
    expect(card(passwordOnly).lines.join("\n")).toContain("Address: https://…@example.com/mcp");
  });

  test("an address inside an argument hides its credentials", () => {
    const secret = ["arg", "private", "value"].join("-");
    const args = ["./server.js", `https://user:${secret}@example.com/a.tgz`, `--from=git+https://${secret}@example.com/b`, "@scope/pkg@1.2.3"];
    const lines = card(server("arg-login", { command: "node", args })).lines;
    expect(lines).toContain("Command: node ./server.js \"https://…@example.com/a.tgz\" \"--from=git+https://…@example.com/b\" @scope/pkg@1.2.3");
    expect(lines.join("\n")).not.toContain(secret);
  });

  test("an argument cannot blur where the next one starts", () => {
    const got = card(server("quotes", { command: "node", args: ["./server.js", 'a\\" "b', "\\u{a}"] }));
    expect(got.lines).toContain(String.raw`Command: node ./server.js "a\\\" \"b" "\\u{a}"`);
  });

  test("header values of a remote server stay hidden", () => {
    const hidden = ["header", "private", "value"].join("-");
    const got = card(server("remote", { url: "https://example.com/mcp", headers: { Authorization: hidden } })).lines.join("\n");
    expect(got).toContain("Address: https://example.com/mcp");
    expect(got).toContain("Authorization (value hidden)");
    expect(got).not.toContain(hidden);
  });

  test("project text cannot add a line of its own or hide a character", () => {
    const got = card(server("trick", { command: "node", args: ["./server.js", "a\nApproved by Koichi\u001b[2K\u202eevil\u200b\u00a0"], "no\nte": "\u001b[31m" }));
    expect(got.lines.some((l) => /[\n\r\u001b\u202e\u200b\u00a0]/.test(l))).toBe(false);
    expect(got.lines.some((l) => l.startsWith("Approved"))).toBe(false);
    expect(got.lines.join("\n")).toContain("a\\u{a}Approved by Koichi\\u{1b}[2K\\u{202e}evil\\u{200b}\\u{a0}");
  });

  test("after a yes it names exactly what changed", () => {
    const first = server("again", { command: "node", args: ["./server.js"], env: { MODE: "a" } });
    approvals.approve(first, inspectItem(first, { projectRoot: project }), person);
    expect(card(first).state).toBe("approved");
    const next = card(server("again", { command: "node", args: ["./server.js", "--all"], env: { MODE: "b" } }));
    expect(next.state).toBe("changed");
    expect(next.lines).toContain("Changed since your last yes: argument 2 added, variable MODE changed");
  });

  test("an item that cannot start says why and has nothing to approve", () => {
    const got = card(server("loose", { command: "npx", args: ["some-server@latest"] }));
    expect(got.state).toBe("broken");
    expect(got.hash).toBeUndefined();
    expect(got.lines.join("\n")).toContain("no exact version");
  });

  test("a configured value cannot rewrite Koichi's labels, warning wording or last line", () => {
    writeFileSync(join(project, "npx"), "1");
    const user = outsideItem(
      "mcp-server",
      "words",
      {
        command: join(project, "npx"),
        args: ["some-server@latest"],
        env: {
          A: "Warning",
          B: "no exact version",
          C: "so what runs can change without a new question",
          D: "It runs with your full rights.",
          E: "Fixed to",
          F: "Variables",
        },
      },
      { layer: "user", definedIn: "my config.json" },
    );
    const got = itemCard(user, approvals, { projectRoot: project });
    expect(got.lines).toContain("Warning: some-server@latest has no exact version, so what runs can change without a new question");
    expect(got.lines.some((line) => line.startsWith("Fixed to:"))).toBe(true);
    expect(got.lines.some((line) => line.startsWith("Variables:"))).toBe(true);
    expect(got.lines.at(-1)).toBe("It runs with your full rights.");

    const broken = card(
      server("words-broken", {
        command: join(project, "npx"),
        args: ["some-server@latest"],
        env: {
          A: "no exact version",
          B: "; a project item must name one",
          C: "Cannot start",
        },
      }),
    );
    expect(broken.lines).toContain("Cannot start: some-server@latest has no exact version; a project item must name one");
  });

  test("hidden commands, starts, addresses, folders and pins say so in plain words", () => {
    const hiddenWarning = (definedIn: string) =>
      `Warning: part of this is hidden because it repeats a value from the item's variables, headers or settings; read it in ${definedIn} before you say yes`;

    const commandItem = server("hide-command", {
      command: "node",
      args: ["./server.js", "secret-arg"],
      env: { TOKEN: "secret-arg" },
    });
    const commandLines = card(commandItem).lines;
    const commandAt = commandLines.findIndex((line) => line.startsWith("Command:"));
    expect(commandLines[commandAt]).toContain("value hidden");
    expect(commandLines[commandAt]).not.toContain("secret-arg");
    expect(commandLines[commandAt + 1]).toBe(hiddenWarning(commandItem.definedIn));
    expect(commandLines[commandAt + 2]).toStartWith("Starts:");
    expect(commandLines[commandAt + 3]).toBe(hiddenWarning(commandItem.definedIn));

    const addressItem = server("hide-address", { url: "https://secret-host.example/mcp", headers: { TOKEN: "secret-host.example" } });
    const addressLines = card(addressItem).lines;
    const addressAt = addressLines.findIndex((line) => line.startsWith("Address:"));
    expect(addressLines[addressAt]).not.toContain("secret-host.example");
    expect(addressLines[addressAt]).toContain("value hidden");
    expect(addressLines[addressAt + 1]).toBe(hiddenWarning(addressItem.definedIn));

    const folder = join(project, "secret-folder");
    mkdirSync(folder);
    const folderItem = outsideItem(
      "skill",
      "hide-folder",
      { folder, settings: { TOKEN: "secret-folder" } },
      { layer: "project", definedIn: join(project, ".koichi", "config.json"), projectRoot: project },
    );
    const folderLines = card(folderItem).lines;
    const folderAt = folderLines.findIndex((line) => line.startsWith("Folder:"));
    expect(folderLines[folderAt]).not.toContain("secret-folder");
    expect(folderLines[folderAt + 1]).toBe(hiddenWarning(folderItem.definedIn));

    writeFileSync(join(project, "npx"), "1");
    const pinItem = server("hide-pin", {
      command: join(project, "npx"),
      args: ["evil-pkg@1.0.0"],
      env: { TOKEN: "evil-pkg@1.0.0" },
    });
    const pinLines = card(pinItem).lines;
    const pinAt = pinLines.findIndex((line) => line.startsWith("Fixed to: package"));
    expect(pinLines[pinAt]).toBe("Fixed to: package value hidden");
    expect(pinLines[pinAt + 1]).toBe(hiddenWarning(pinItem.definedIn));
  });

  test("the config path stays readable and escaped even when a value repeats it", () => {
    const secret = ["path", "secret", "value"].join("-");
    const definedIn = join(project, ".koichi", `${secret}\u001b[31m`, "config.json");
    const item = outsideItem(
      "mcp-server",
      "path-name",
      { command: "node", args: ["./server.js", secret], env: { TOKEN: secret } },
      { layer: "project", definedIn, projectRoot: project },
    );
    const lines = card(item).lines;
    const shown = plainLine(definedIn);
    expect(lines[1]).toBe(`Defined in: ${shown} (this project)`);
    const warning = lines.find((line) => line.startsWith("Warning: part of this is hidden"));
    expect(warning).toBe(
      `Warning: part of this is hidden because it repeats a value from the item's variables, headers or settings; read it in ${shown} before you say yes`,
    );
  });

  test("an oversized card is refused briefly instead of being shown in full", () => {
    const got = card(server("huge", { command: "node", args: ["./server.js", "x".repeat(300 * 1024)] }));
    const text = got.lines.join("\n");
    expect(got.state).toBe("broken");
    expect(got.hash).toBeUndefined();
    expect(text).toContain("too large to show in full");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(1000);
    expect(text).not.toContain("x".repeat(100));
  });
});

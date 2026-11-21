import { describe, expect, test } from "bun:test";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";

describe("parseCommand", () => {
  test("splits words on whitespace", () => {
    const r = parseCommand("git  status\t--short");
    expect(r).toEqual({ ok: true, chain: { stages: [{ argv: ["git", "status", "--short"] }], ops: [] } });
  });

  test("single quotes group without escapes", () => {
    const r = parseCommand("git commit -m 'a \"b\" c\\d'");
    expect(r).toEqual({ ok: true, chain: { stages: [{ argv: ["git", "commit", "-m", 'a "b" c\\d'] }], ops: [] } });
  });

  test("double quotes group with backslash escapes", () => {
    const r = parseCommand('echo "a\\"b\\\\c"');
    expect(r).toEqual({ ok: true, chain: { stages: [{ argv: ["echo", 'a"b\\c'] }], ops: [] } });
  });

  test("empty quoted strings are words", () => {
    const r = parseCommand('echo ""');
    expect(r).toEqual({ ok: true, chain: { stages: [{ argv: ["echo", ""] }], ops: [] } });
  });

  test("separates every operator", () => {
    const r = parseCommand("ls -la | grep foo && echo done || echo fail; echo end");
    expect(r).toEqual({
      ok: true,
      chain: {
        stages: [
          { argv: ["ls", "-la"] },
          { argv: ["grep", "foo"] },
          { argv: ["echo", "done"] },
          { argv: ["echo", "fail"] },
          { argv: ["echo", "end"] },
        ],
        ops: ["|", "&&", "||", ";"],
      },
    });
  });

  test("quoted operators stay literal", () => {
    const r = parseCommand('echo "a|b" \'c&&d\'');
    expect(r).toEqual({ ok: true, chain: { stages: [{ argv: ["echo", "a|b", "c&&d"] }], ops: [] } });
  });

  test.each([
    ["echo $(whoami)", "substitution"],
    ["echo `whoami`", "backtick"],
    ["echo $HOME", "dollar"],
    ["echo ${HOME}", "braces"],
    ["echo %PATH%", "percent"],
    ["ls > out.txt", "redirect"],
    ["ls >> out.txt", "append"],
    ["cat < in.txt", "input"],
    ["cmd 2> err.txt", "fd"],
    ["sleep 1 &", "lone"],
    ["echo *.ts", "star"],
    ["echo foo?", "question"],
    ["echo [abc]", "bracket"],
    ["echo 'unclosed", "quote"],
    ['echo "unclosed', "quote"],
    ["| ls", "leading"],
    ["ls |", "trailing"],
    ["ls && && git status", "doubled"],
    ["ls\npwd", "newline"],
    ["", "empty"],
    ["   ", "blank"],
  ])("marks %p opaque", (text) => {
    const r = parseCommand(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.opaque).toBe(true);
  });

  test("quoted globs and redirects are literal", () => {
    expect(parseCommand('echo "*"').ok).toBe(true);
    expect(parseCommand("echo '>'").ok).toBe(true);
    expect(parseCommand("echo '$HOME'").ok).toBe(true);
  });

  test("lone percent is literal", () => {
    const r = parseCommand("echo 100%");
    expect(r).toEqual({ ok: true, chain: { stages: [{ argv: ["echo", "100%"] }], ops: [] } });
  });
});

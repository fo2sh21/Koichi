import { describe, expect, test } from "bun:test";
import { parseSkillFile, type ParsedSkill } from "../src/skills/frontmatter.ts";

function skill(text: string, folder = "my-skill"): ParsedSkill {
  const result = parseSkillFile(text, folder);
  if ("error" in result) throw new Error(result.error);
  return result;
}

function errorOf(text: string, folder = "my-skill"): string {
  const result = parseSkillFile(text, folder);
  if (!("error" in result)) throw new Error("expected a parse error");
  return result.error;
}

const minimal = `---
name: my-skill
description: Does the thing.
---
Body line one.

Body line two.
`;

describe("parseSkillFile basics", () => {
  test("parses name, description and trimmed body", () => {
    const parsed = skill(minimal);
    expect(parsed.name).toBe("my-skill");
    expect(parsed.description).toBe("Does the thing.");
    expect(parsed.body).toBe("Body line one.\n\nBody line two.");
    expect(parsed.raw).toBe(minimal);
    expect(parsed.allowedTools).toEqual([]);
    expect(parsed.requiresTools).toEqual([]);
    expect(parsed.paths).toEqual([]);
    expect(parsed.manualOnly).toBe(false);
    expect(parsed.argumentHint).toBeUndefined();
  });

  test("accepts a BOM, CRLF line endings and an empty body", () => {
    const parsed = skill("\uFEFF---\r\nname: my-skill\r\ndescription: \"Hi\"\r\n---\r\n\r\n");
    expect(parsed.name).toBe("my-skill");
    expect(parsed.description).toBe("Hi");
    expect(parsed.body).toBe("");
    expect(parsed.raw.startsWith("\uFEFF---")).toBe(true);
  });

  test("keeps the body text exactly between the delimiters", () => {
    const parsed = skill("---\nname: my-skill\ndescription: d\n---\n  indented\n\n# heading\n");
    expect(parsed.body).toBe("  indented\n\n# heading");
  });

  test("ignores unknown keys and their nested content", () => {
    const parsed = skill(`---
name: my-skill
description: d
license: MIT
custom:
  nested:
    - one
    - two
---
Body
`);
    expect(parsed.name).toBe("my-skill");
  });
});

describe("parseSkillFile strings and comments", () => {
  test("parses single and double quoted strings", () => {
    const parsed = skill(`---
name: 'my-skill'
description: "Line\\nTab\\there \\"quote\\" \\u00e9"
metadata:
  requires-tools: ["a", 'b c']
---
`);
    expect(parsed.name).toBe("my-skill");
    expect(parsed.description).toBe('Line Tab here "quote" é');
    expect(parsed.requiresTools).toEqual(["a", "b c"]);
  });

  test("unescapes doubled single quotes", () => {
    const parsed = skill(`---
name: my-skill
description: 'It''s fine'
---
`);
    expect(parsed.description).toBe("It's fine");
  });

  test("strips comments outside quotes but keeps hashes inside values", () => {
    const parsed = skill(`---
# leading comment
name: my-skill # trailing
description: "value # kept" # dropped
argument-hint: it's # comment
---
`);
    expect(parsed.name).toBe("my-skill");
    expect(parsed.description).toBe("value # kept");
    expect(parsed.argumentHint).toBe("it's");
  });

  test("cleans description control characters and whitespace", () => {
    const parsed = skill(`---
name: my-skill
description: "  Hello\\t\\n\u0000 world  "
---
`);
    expect(parsed.description).toBe("Hello world");
  });

  test("supports block text with literal and folded styles and chomping", () => {
    const parsed = skill(`---
name: my-skill
description: |
  First line
  Second line

  Fourth line
allowed-tools: [Read, Write]
paths: [one, two]
argument-hint: |+
  hint

---
`);
    expect(parsed.description).toBe("First line Second line Fourth line");
    expect(parsed.allowedTools).toEqual(["Read", "Write"]);
    expect(parsed.paths).toEqual(["one", "two"]);
    expect(parsed.argumentHint).toBe("hint\n\n");
  });

  test("supports literal strip and folded clip chomping", () => {
    const literal = skill(`---
name: my-skill
description: d
argument-hint: |-
  one
  two
---
`);
    expect(literal.argumentHint).toBe("one\ntwo");

    const folded = skill(`---
name: my-skill
description: d
argument-hint: >
  alpha
  beta
---
`);
    expect(folded.argumentHint).toBe("alpha beta\n");
  });

  test("supports folded keep chomping", () => {
    const parsed = skill(`---
name: my-skill
description: d
argument-hint: >+
  alpha
  beta

---
`);
    expect(parsed.argumentHint).toBe("alpha beta\n\n");
  });
});

describe("parseSkillFile lists and metadata", () => {
  test("parses allowed-tools and paths as inline lists", () => {
    const parsed = skill(`---
name: my-skill
description: d
allowed-tools: [Read, "Bash(git:*)", 'Grep']
paths: [src/a.ts, "docs/my file.md"]
argument-hint: <file>
---
`);
    expect(parsed.allowedTools).toEqual(["Read", "Bash(git:*)", "Grep"]);
    expect(parsed.paths).toEqual(["src/a.ts", "docs/my file.md"]);
    expect(parsed.argumentHint).toBe("<file>");
  });

  test("parses comma and space separated strings", () => {
    const comma = skill(`---
name: my-skill
description: d
allowed-tools: Read, Write, Bash(git:*)
paths: src/a.ts, docs/b.md
---
`);
    expect(comma.allowedTools).toEqual(["Read", "Write", "Bash(git:*)"]);
    expect(comma.paths).toEqual(["src/a.ts", "docs/b.md"]);

    const spaced = skill(`---
name: my-skill
description: d
allowed-tools: Read Write Grep
paths: src/a.ts docs/b.md
---
`);
    expect(spaced.allowedTools).toEqual(["Read", "Write", "Grep"]);
    expect(spaced.paths).toEqual(["src/a.ts", "docs/b.md"]);
  });

  test("parses dash lists", () => {
    const parsed = skill(`---
name: my-skill
description: d
allowed-tools:
  - Read
  - "Bash(git:*)"
paths:
  - src/
  - tests/
---
`);
    expect(parsed.allowedTools).toEqual(["Read", "Bash(git:*)"]);
    expect(parsed.paths).toEqual(["src/", "tests/"]);
  });

  test("parses metadata.requires-tools and ignores other metadata", () => {
    const parsed = skill(`---
name: my-skill
description: d
metadata:
  author: someone
  requires-tools:
    - terminal
    - git
  nested:
    deep: yes
---
`);
    expect(parsed.requiresTools).toEqual(["terminal", "git"]);
  });

  test("parses requires-tools from an inline list", () => {
    const parsed = skill(`---
name: my-skill
description: d
metadata:
  requires-tools: [terminal, "git"]
---
`);
    expect(parsed.requiresTools).toEqual(["terminal", "git"]);
  });

  test("reads disable-model-invocation", () => {
    expect(
      skill(`---
name: my-skill
description: d
disable-model-invocation: true
---
`).manualOnly,
    ).toBe(true);
    expect(
      skill(`---
name: my-skill
description: d
disable-model-invocation: false
---
`).manualOnly,
    ).toBe(false);
  });
});

describe("parseSkillFile errors", () => {
  test("rejects missing or malformed frontmatter", () => {
    expect(errorOf("no frontmatter\n")).toContain("start with ---");
    expect(errorOf("---\nname: my-skill\ndescription: d\n")).toContain("closing ---");
    expect(errorOf("---\nname my-skill\n---\n")).toContain("key: value");
    expect(errorOf("---\nname: my-skill\ndescription: d\n  stray: yes\n---\n")).toContain("indented");
  });

  test("validates name and folder", () => {
    expect(errorOf("---\ndescription: d\n---\n")).toContain("name is required");
    expect(errorOf("---\nname: Bad_Name\ndescription: d\n---\n")).toContain("lowercase");
    expect(errorOf("---\nname: -bad\ndescription: d\n---\n")).toContain("lowercase");
    expect(errorOf(`---\nname: ${"a".repeat(65)}\ndescription: d\n---\n`, "a".repeat(65))).toContain("64");
    expect(errorOf("---\nname: other\ndescription: d\n---\n", "my-skill")).toContain("must match its folder");
  });

  test("requires a description", () => {
    expect(errorOf("---\nname: my-skill\ndescription:   \n---\n")).toContain("description is required");
    expect(errorOf("---\nname: my-skill\n---\n")).toContain("description is required");
  });

  test("rejects duplicate known keys but allows duplicate unknown keys", () => {
    expect(errorOf("---\nname: my-skill\nname: my-skill\ndescription: d\n---\n")).toContain("duplicate");
    expect(
      errorOf(`---
name: my-skill
description: d
metadata:
  requires-tools: git
  requires-tools: bash
---
`),
    ).toContain("duplicate");
    const ok = skill("---\nname: my-skill\ndescription: d\nfoo: 1\nfoo: 2\n---\n");
    expect(ok.name).toBe("my-skill");
  });

  test("rejects anchors, tags and aliases", () => {
    expect(errorOf("---\nname: my-skill\ndescription: &anchor text\n---\n")).toContain("anchors");
    expect(errorOf("---\nname: my-skill\ndescription: *alias\n---\n")).toContain("anchors");
    expect(errorOf("---\nname: my-skill\ndescription: !!str text\n---\n")).toContain("anchors");
    expect(errorOf("---\nname: my-skill\ndescription: d\nallowed-tools: [&a Read]\n---\n")).toContain("anchors");
  });

  test("rejects malformed scalars and lists", () => {
    expect(errorOf('---\nname: my-skill\ndescription: "unterminated\n---\n')).toContain("unterminated");
    expect(errorOf("---\nname: my-skill\ndescription: 'unterminated\n---\n")).toContain("unterminated");
    expect(errorOf('---\nname: my-skill\ndescription: "bad \\q"\n---\n')).toContain("escape");
    expect(errorOf("---\nname: my-skill\ndescription: d\nallowed-tools: [Read, ]\n---\n")).toContain("empty item");
    expect(errorOf("---\nname: my-skill\ndescription: d\nallowed-tools: [Read\n---\n")).toContain("unterminated inline list");
    expect(errorOf("---\nname: my-skill\ndescription: d\ndisable-model-invocation: maybe\n---\n")).toContain("true or false");
    expect(errorOf("---\nname: my-skill\ndescription: d\nmetadata: nope\n---\n")).toContain("metadata must be a map");
  });

  test("rejects skills over 60,000 characters", () => {
    const base = "---\nname: my-skill\ndescription: d\n---\n";
    const text = base + "x".repeat(60_001 - base.length);
    expect(errorOf(text)).toContain("60,000");
  });
});

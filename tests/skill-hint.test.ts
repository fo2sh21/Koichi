import { describe, expect, test } from "bun:test";
import { hintSkills, renderSkillHint } from "../src/skills/hint.ts";
import type { Skill } from "../src/skills/types.ts";

/** 22 invented skills used only by this lexical fixture. */
const FIXTURE_SKILLS: { name: string; description: string }[] = [
  { name: "sql-migrations", description: "Plan and apply database schema migrations safely" },
  { name: "image-resizer", description: "Resize and crop images for web pages" },
  { name: "pdf-forms", description: "Fill and extract data from PDF forms" },
  { name: "commit-messages", description: "Draft clear git commit messages from staged changes" },
  { name: "changelog-writer", description: "Compile release notes and changelog entries from merged pull requests" },
  { name: "api-contract-tester", description: "Generate contract tests for HTTP endpoints and OpenAPI schemas" },
  { name: "env-file-auditor", description: "Audit environment variable files for missing keys and unsafe defaults" },
  { name: "docker-compose-helper", description: "Write and debug Docker Compose service definitions" },
  { name: "graphql-schema-designer", description: "Design GraphQL types, queries, and mutations" },
  { name: "accessibility-audit", description: "Check pages for accessibility issues and WCAG contrast" },
  { name: "performance-profiler", description: "Profile slow functions and identify CPU or memory hotspots" },
  { name: "mail-merge", description: "Personalize and send bulk email campaigns" },
  { name: "backup-rotator", description: "Rotate and verify encrypted database backups" },
  { name: "invoice-parser", description: "Extract line items and totals from vendor invoices" },
  { name: "seo-sitemap", description: "Generate XML sitemaps and robots rules for search crawlers" },
  { name: "regex-builder", description: "Explain, test, and simplify regular expressions" },
  { name: "color-palette", description: "Create harmonious color palettes and hex swatches" },
  { name: "spreadsheet-formulas", description: "Fix broken spreadsheet formulas and pivot tables" },
  { name: "webhook-verifier", description: "Validate signed webhook payloads and replay attacks" },
  { name: "meeting-notes", description: "Summarize meeting transcripts into action items and decisions" },
  { name: "markdown-lint", description: "Check Markdown files for broken links and style rules" },
  { name: "link-checker", description: "Find broken links and anchors in Markdown and HTML pages" },
];

function fixtureSkill(name: string, description: string): Skill {
  return {
    name,
    description,
    body: "Do the work.",
    dir: `/fixture/${name}`,
    filePath: `/fixture/${name}/SKILL.md`,
    source: "builtin",
    scope: "builtin",
    layout: "single",
    status: "active",
  } as unknown as Skill;
}

const SKILLS = FIXTURE_SKILLS.map(({ name, description }) => fixtureSkill(name, description));

const MATCH_CASES: { message: string; expected: string[] }[] = [
  { message: "Write database schema migrations for the orders table", expected: ["sql-migrations"] },
  { message: "Plan the database migration for orders", expected: ["sql-migrations"] },
  { message: "Resize these product images for the storefront", expected: ["image-resizer"] },
  { message: "Crop this photo to a square", expected: ["image-resizer"] },
  { message: "Extract the fields from this PDF form", expected: ["pdf-forms"] },
  { message: "Fill out the fields in this PDF", expected: ["pdf-forms"] },
  { message: "Draft a commit message for these staged changes", expected: ["commit-messages"] },
  { message: "What should my commit message say", expected: ["commit-messages"] },
  { message: "Compile release notes from the merged pull requests", expected: ["changelog-writer"] },
  { message: "Write changelog entries for this release", expected: ["changelog-writer"] },
  { message: "Generate contract tests for these HTTP endpoints", expected: ["api-contract-tester"] },
  { message: "Check the OpenAPI schema for our endpoints", expected: ["api-contract-tester"] },
  { message: "Audit our environment variable files for missing keys", expected: ["env-file-auditor"] },
  { message: "Check which env keys are missing from the defaults", expected: ["env-file-auditor"] },
  { message: "Debug this Docker Compose service setup", expected: ["docker-compose-helper"] },
  { message: "Write a compose file for Postgres", expected: ["docker-compose-helper"] },
  { message: "Design GraphQL types and mutations for user profiles", expected: ["graphql-schema-designer"] },
  { message: "Check this page for WCAG contrast problems", expected: ["accessibility-audit"] },
  { message: "Check the interface for accessibility problems", expected: ["accessibility-audit"] },
  { message: "Profile this slow function and find the memory hotspots", expected: ["performance-profiler"] },
  { message: "Which CPU hotspots should I investigate?", expected: ["performance-profiler"] },
  { message: "Personalize this bulk email campaign", expected: ["mail-merge"] },
  { message: "Send a bulk email campaign to our customers", expected: ["mail-merge"] },
  { message: "Rotate the encrypted database backups and verify them", expected: ["backup-rotator"] },
  { message: "Extract line items and totals from these vendor invoices", expected: ["invoice-parser"] },
  { message: "Generate an XML sitemap and robots rules", expected: ["seo-sitemap"] },
  { message: "Simplify this regular expression and explain it", expected: ["regex-builder"] },
  { message: "Create a harmonious color palette with hex swatches", expected: ["color-palette"] },
  { message: "Fix the broken spreadsheet formula and pivot table", expected: ["spreadsheet-formulas"] },
  { message: "Validate this signed webhook payload", expected: ["webhook-verifier"] },
  { message: "Summarize the meeting transcript into action items and decisions", expected: ["meeting-notes"] },
  { message: "Apply the style rules to this Markdown document", expected: ["markdown-lint"] },
  { message: "Validate the HTML anchors on this page", expected: ["link-checker"] },
  // Clearly names two skills, so both are expected.
  { message: "Find broken links in these Markdown files", expected: ["link-checker", "markdown-lint"] },
];

const NO_MATCH_MESSAGES: string[] = [
  "fix the bug",
  "continue",
  "run the tests",
  "explain this function",
  "look at the logs",
  "update the README",
  "why did the build fail",
  "show me the git diff",
  "open the settings page",
  "what does this error mean",
  "refactor this module for clarity",
  "add a comment to this line",
  "can you check my spelling",
  "restart the server",
  "make the button blue",
  "who wrote this paragraph",
  "summarize this paragraph",
  "what time is it",
  "tell me a joke",
  "move the appointment to tomorrow",
  "create a new branch",
  "delete the old files",
  "install the dependencies",
  "format the output nicely",
  "rename this variable",
  "translate this sentence",
  "print hello world",
  "browse the internet for cats",
  "count the number of rows",
  "draw a picture of a cat",
  "what is the weather today",
  "change the font size",
  "restart the laptop",
  "schedule a reminder for Friday",
];

describe("skill hint lexical fixture (22 skills, >= 60 messages)", () => {
  test("fixture covers at least 20 skills and 60 messages split evenly", () => {
    expect(FIXTURE_SKILLS.length).toBeGreaterThanOrEqual(20);
    expect(MATCH_CASES.length + NO_MATCH_MESSAGES.length).toBeGreaterThanOrEqual(60);
    expect(MATCH_CASES.length).toBe(NO_MATCH_MESSAGES.length);
  });

  test("matches at least 20 of the distinct target skills", () => {
    const hinted = new Set<string>();
    for (const entry of MATCH_CASES) {
      for (const name of hintSkills(entry.message, SKILLS)) hinted.add(name);
    }
    expect(hinted.size).toBeGreaterThanOrEqual(20);
  });

  test("renders the fixed wording with names only", () => {
    expect(renderSkillHint(["image-resizer"])).toBe(
      "A skill may fit this task: image-resizer. Open it with the skill tool if it does.",
    );
    expect(renderSkillHint(["link-checker", "markdown-lint"])).toBe(
      "A skill may fit this task: link-checker, markdown-lint. Open it with the skill tool if it does.",
    );
    expect(renderSkillHint([])).toBeUndefined();
    expect(renderSkillHint(["bad\nname", "good-name"])).toBe(
      "A skill may fit this task: good-name. Open it with the skill tool if it does.",
    );
  });

  test("no hint for ordinary messages", () => {
    const wrongMatches: string[] = [];
    for (const message of NO_MATCH_MESSAGES) {
      const got = hintSkills(message, SKILLS);
      if (got.length > 0) wrongMatches.push(`${JSON.stringify(message)} -> ${got.join(", ")}`);
    }
    expect(wrongMatches).toEqual([]);
  });

  test("words found only in a skill's body never give a hint", () => {
    const body = "kubernetes ingress certificate rotation cluster namespace";
    const skill = { ...SKILLS[0]!, body } as Skill;
    expect(hintSkills(body, [skill, ...SKILLS.slice(1)])).toEqual([]);
  });

  test("hint only clearly matching skills, never more than two", () => {
    const right: string[] = [];
    const wrongMatches: string[] = [];
    const falseHints = NO_MATCH_MESSAGES.filter((message) => hintSkills(message, SKILLS).length > 0);
    let hintCount = 0;
    for (const { message, expected } of MATCH_CASES) {
      const got = hintSkills(message, SKILLS);
      if (got.length > 0) hintCount += 1;
      if (got.length > 0 && got.length <= 2 && got.length === expected.length && expected.every((name) => got.includes(name))) {
        right.push(message);
      } else {
        wrongMatches.push(`${JSON.stringify(message)} -> [${got.join(", ")}], expected [${expected.join(", ")}]`);
      }
    }
    const wrong = falseHints.length + wrongMatches.length;
    console.log(
      `skill hint fixture: ${right.length} right, ${wrong} wrong (${SKILLS.length} skills, ${MATCH_CASES.length + NO_MATCH_MESSAGES.length} messages, ${NO_MATCH_MESSAGES.length} with no match)`,
    );
    expect(wrongMatches).toEqual([]);
    expect(hintCount).toBe(MATCH_CASES.length);
  });
});

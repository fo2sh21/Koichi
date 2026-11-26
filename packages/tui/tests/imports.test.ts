import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const SRC = join(fileURLToPath(import.meta.url), "..", "..", "src");

function collect(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...collect(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

test("tui src imports only opentui plus client and protocol", () => {
  const files = collect(SRC);
  expect(files.length).toBeGreaterThan(0);
  const bad: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const re = /^\s*(?:import|export)[^\n]*?\bfrom\s*["']([^"']+)["']/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const spec = m[1]!;
      const ok =
        spec.startsWith("./") ||
        spec.startsWith("../") ||
        spec === "@opentui/core" ||
        spec.startsWith("../../../src/client/") ||
        spec.startsWith("../../../src/protocol/");
      if (!ok) bad.push(`${file}: ${spec}`);
    }
  }
  expect(bad).toEqual([]);
});

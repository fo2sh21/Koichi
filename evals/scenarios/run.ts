import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { realHooks, runAll } from "./runner.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const scenariosRoot = join(import.meta.dir);
const harnessRoot = join(scenariosRoot, "..", "..");

const onlyRaw = arg("--only");
const tagRaw = arg("--tag");
const modeRaw = arg("--mode");
if (modeRaw !== undefined && modeRaw !== "auto" && modeRaw !== "build" && modeRaw !== "smart") {
  console.error("--mode must be auto|build|smart");
  process.exit(2);
}

const dirs = readdirSync(scenariosRoot)
  .map((e) => join(scenariosRoot, e))
  .filter((p) => {
    try {
      return statSync(p).isDirectory() && statSync(join(p, "scenario.json")).isFile();
    } catch {
      return false;
    }
  })
  .sort();

const outDir = arg("--out") ?? join(scenariosRoot, "out", new Date().toISOString().replace(/[:.]/g, "-"));
const report = await runAll(
  dirs,
  {
    outDir,
    model: arg("--model"),
    only: onlyRaw === undefined ? undefined : onlyRaw.split(","),
    tag: tagRaw,
    modeOverride: modeRaw as "auto" | "build" | "smart" | undefined,
  },
  realHooks,
  harnessRoot,
);
console.log(`run root: ${report.runRoot}`);
console.log(`results: ${report.jsonPath}`);
console.log(`summary: ${report.mdPath}`);
const failed = report.results.filter((r) => !r.pass);
if (failed.length > 0) {
  console.log(`failed: ${failed.map((r) => r.id).join(", ")}`);
  process.exit(1);
}

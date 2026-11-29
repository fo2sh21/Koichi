import { join } from "node:path";
import { DEFAULT_SOURCE } from "./prepare.ts";
import { realPolyHooks, runAll, type PolyMode } from "./runner.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const polyRoot = join(import.meta.dir);
const harnessRoot = join(polyRoot, "..", "..");

const onlyRaw = arg("--only");
const langRaw = arg("--lang");
const triesRaw = arg("--tries");
const modeRaw = arg("--mode") ?? "build";

if (langRaw !== undefined && langRaw !== "javascript" && langRaw !== "python") {
  console.error("--lang must be javascript|python");
  process.exit(2);
}
if (triesRaw !== undefined && triesRaw !== "1" && triesRaw !== "2") {
  console.error("--tries must be 1|2");
  process.exit(2);
}
if (modeRaw !== "auto" && modeRaw !== "build" && modeRaw !== "smart") {
  console.error("--mode must be auto|build|smart");
  process.exit(2);
}

const sourceDir = arg("--source") ?? DEFAULT_SOURCE;
const outDir = arg("--out") ?? join(polyRoot, "out", new Date().toISOString().replace(/[:.]/g, "-"));

const report = await runAll(
  sourceDir,
  arg("--subset") ?? join(polyRoot, "subset.json"),
  {
    outDir,
    model: arg("--model"),
    lang: langRaw,
    only: onlyRaw === undefined ? undefined : onlyRaw.split(","),
    tries: triesRaw === "1" ? 1 : 2,
    mode: modeRaw as PolyMode,
  },
  realPolyHooks,
  harnessRoot,
);
console.log(`run root: ${report.runRoot}`);
console.log(`results: ${report.jsonPath}`);
console.log(`summary: ${report.mdPath}`);
const failed = report.results.filter((r) => !r.pass2 && !r.infraError);
const infra = report.results.filter((r) => r.infraError);
if (infra.length > 0) {
  console.log(`infra: ${infra.map((r) => `${r.lang}/${r.name}`).join(", ")}`);
}
if (failed.length > 0) {
  console.log(`failed: ${failed.map((r) => `${r.lang}/${r.name}`).join(", ")}`);
  process.exit(1);
}
if (infra.length > 0) process.exit(1);

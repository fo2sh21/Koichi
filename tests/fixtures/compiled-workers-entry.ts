import { runScript } from "../../src/codemode/sandbox.ts";
import { createParsePool } from "../../src/index/pool.ts";
import { lstatMany } from "../../src/core/store/stat-batch.ts";

const host = { tools: [], call: async () => Promise.reject(new Error("no tools")), help: () => "" };
console.log(`SCRIPT:${await runScript(`text("script-ok");`, host)}`);
const pool = createParsePool({ workers: 1 });
const parsed = await pool.parse("typescript", "export function compiledProbe() {}\n").catch((e: unknown) => String(e));
console.log(`PARSE:${typeof parsed === "string" ? parsed : parsed.defs.map((d) => d.name).join(",")}`);
pool.close();
const rows = lstatMany(Array.from({ length: 64 }, () => process.execPath));
console.log(`STAT:${rows === null ? "none" : rows.every((r) => r !== null && r.isFile()) ? "stat-ok" : "bad"}`);
process.exit(0);

import { runScript } from "../../src/codemode/sandbox.ts";
import { createParsePool } from "../../src/index/pool.ts";

const host = { tools: [], call: async () => Promise.reject(new Error("no tools")), help: () => "" };
console.log(`SCRIPT:${await runScript(`text("script-ok");`, host)}`);
const pool = createParsePool({ workers: 1 });
const parsed = await pool.parse("typescript", "export function compiledProbe() {}\n").catch((e: unknown) => String(e));
console.log(`PARSE:${typeof parsed === "string" ? parsed : parsed.defs.map((d) => d.name).join(",")}`);
pool.close();
process.exit(0);

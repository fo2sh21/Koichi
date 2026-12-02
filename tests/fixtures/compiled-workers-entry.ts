import { runScript } from "../../src/codemode/sandbox.ts";

const host = { tools: [], call: async () => Promise.reject(new Error("no tools")), help: () => "" };
console.log(`SCRIPT:${await runScript(`text("script-ok");`, host)}`);
process.exit(0);

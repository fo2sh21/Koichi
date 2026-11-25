import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { protocolSchemaJson } from "../src/protocol/schema.ts";

const ROOT = join(import.meta.dir, "..");
mkdirSync(join(ROOT, "protocol"), { recursive: true });
writeFileSync(join(ROOT, "protocol", "schema.json"), protocolSchemaJson());
console.log("wrote protocol/schema.json");

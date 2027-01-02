import { writeFileSync } from "node:fs";
import { startDaemon } from "../../src/daemon/server.ts";
import { mcpOutsideItemsForState } from "../../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../../src/tools/catalog.ts";
import { turnProvider, type FakeStep } from "./mcp-kill-fixtures.ts";

interface ChildSpec {
  stateDir: string;
  dbPath: string;
  readyFile: string;
  server: string;
  tool: string;
  steps: FakeStep[];
}

const spec = JSON.parse(process.argv[2]!) as ChildSpec;

try {
  const daemon = await startDaemon({
    catalog: defaultCatalog(),
    stateDir: spec.stateDir,
    dbPath: spec.dbPath,
    requireAuth: false,
    pollMs: 10,
    outsideItems: (p) => mcpOutsideItemsForState(spec.stateDir, p),
    providerFactory: () => turnProvider(spec.server, spec.tool, spec.steps),
  });
  writeFileSync(spec.readyFile, JSON.stringify({ endpoint: daemon.endpoint, pid: process.pid }));
  setInterval(() => {}, 1 << 30);
} catch (err) {
  writeFileSync(`${spec.readyFile}.error`, err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
}

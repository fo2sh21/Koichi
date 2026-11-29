import { openLog } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { connectLocal, createSession } from "../src/client/index.ts";

const INFO = { name: "seed-transcript", version: "0", kind: "human" } as const;

const [stateDir, projectRoot, linesArg] = process.argv.slice(2);
if (!stateDir || !projectRoot) throw new Error("usage: seed-transcript.ts <stateDir> <projectRoot> [lines]");
const LINES = Number.parseInt(linesArg ?? "3000", 10);

const client = await connectLocal({ stateDir }, { ...INFO });
try {
  const created = await createSession(client, { projectRoot, mode: "build" });
  const sessionId = created.session.sessionId as string;
  const db = openLog(`${stateDir}/harness.db`);
  try {
    const PER = 20;
    let n = 0;
    for (let base = 0; base < LINES; base += PER) {
      const count = Math.min(PER, LINES - base);
      const text = Array.from(
        { length: count },
        (_, i) =>
          `seed line ${String(base + i).padStart(4, "0")} - the handler aggregates buffered deltas and fans out one notification per event row`,
      ).join("\n");
      appendTranscript(db, sessionId, [
        { source: "model", item: { kind: "assistant", text, reasoning: [], toolCalls: [] } },
      ]);
      n += count;
    }
    if (n !== LINES) throw new Error(`seeded ${n}, wanted ${LINES}`);
  } finally {
    db.close();
  }
  process.stdout.write(`${sessionId}\n`);
} finally {
  await client.close();
}

import { join } from "node:path";
import { z } from "zod";
import { safeCanonicalAbs } from "../tools/path-policy.ts";
import { norm } from "../tools/paths.ts";
import { capByTime, skillStoreLock, storeFile, type StoreFile, type StoreLock } from "./store-file.ts";

const FILE = "skill-authored.json";
const Hash = z.string().regex(/^[0-9a-f]{64}$/);

export const MAX_AUTHORED_RECORDS = 2000;

export interface AuthoredRecord {
  dir: string;
  hash: string;
  runId: string;
  at: string;
}

const Record = z.strictObject({
  dir: z.string().min(1),
  hash: Hash,
  runId: z.string(),
  at: z.string(),
});

const State = z.strictObject({
  version: z.literal(1),
  records: z.array(Record),
});

type State = z.infer<typeof State>;

function empty(): State {
  return { version: 1, records: [] };
}

export function skillAuthoredPath(stateDir: string): string {
  return join(stateDir, FILE);
}

function samePlace(record: AuthoredRecord, dir: string, hash: string): boolean {
  return record.hash === hash && norm(record.dir) === norm(dir);
}

export class SkillAuthoredStore {
  private readonly lock: StoreLock;
  private readonly store: StoreFile<State>;

  constructor(stateDir: string, lock: StoreLock = skillStoreLock(stateDir)) {
    this.lock = lock;
    this.store = storeFile(stateDir, FILE, State, empty);
  }

  // Remembers which folder and content the user's own agent wrote. Nothing
  // inside the skill folder is read or written here.
  record(input: AuthoredRecord): void {
    const entry: AuthoredRecord = { ...input, dir: safeCanonicalAbs(input.dir) };
    this.store.update(this.lock, (current) => {
      const index = current.records.findIndex((item) => samePlace(item, entry.dir, entry.hash));
      const records =
        index >= 0
          ? current.records.map((item, i) => (i === index ? entry : item))
          : [...current.records, entry];
      return {
        ...current,
        records: capByTime(
          records,
          MAX_AUTHORED_RECORDS,
          (item) => item.at,
          (item) => `${norm(item.dir)} ${item.hash}`,
        ),
      };
    });
  }

  isAuthored(dir: string, hash: string): boolean {
    const wanted = safeCanonicalAbs(dir);
    return this.store.read().records.some((item) => samePlace(item, wanted, hash));
  }
}

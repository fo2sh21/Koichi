import { join } from "node:path";
import { z } from "zod";
import { actingProgram, countsAsPerson } from "../core/person.ts";
import { NotAPersonError, type Approver } from "../outside/approvals.ts";
import { safeCanonicalAbs } from "../tools/path-policy.ts";
import { norm } from "../tools/paths.ts";
import type { SkillSetting } from "./types.ts";
import { skillStoreLock, storeFile, type StoreFile, type StoreLock } from "./store-file.ts";

const FILE = "skill-settings.json";
const Hash = z.string().regex(/^[0-9a-f]{64}$/);

export type SkillKey =
  | { layer: "user"; name: string }
  | { layer: "project"; name: string; dir: string };

export type SkillVersion = SkillKey & { hash: string };

export interface SkillSettingRecord {
  key: SkillKey;
  setting: SkillSetting;
}

const UserKey = z.strictObject({ layer: z.literal("user"), name: z.string().min(1) });
const ProjectKey = z.strictObject({
  layer: z.literal("project"),
  name: z.string().min(1),
  dir: z.string().min(1),
});
const Key = z.discriminatedUnion("layer", [UserKey, ProjectKey]);

const Setting = z.strictObject({
  use: z.enum(["automatic", "manual", "off"]).optional(),
  pinned: z.boolean().optional(),
  acceptedHash: Hash.optional(),
});

const StoredVersion = z.strictObject({ key: Key, hash: Hash });
const StoredBy = z.strictObject({
  clientId: z.string(),
  name: z.string(),
  program: z.string().min(1).max(256).optional(),
  actsAsUser: z.literal(true).optional(),
});
const StoredChoice = z.strictObject({
  a: StoredVersion,
  b: StoredVersion,
  winner: z.enum(["a", "b"]),
  by: StoredBy,
  at: z.string(),
});

const State = z.strictObject({
  version: z.literal(1),
  settings: z.array(z.strictObject({ key: Key, setting: Setting, by: StoredBy.optional() })),
  choices: z.array(StoredChoice),
});

type State = z.infer<typeof State>;

function empty(): State {
  return { version: 1, settings: [], choices: [] };
}

export function skillSettingsPath(stateDir: string): string {
  return join(stateDir, FILE);
}

function keyOf(key: SkillKey): SkillKey {
  if (key.layer === "project") {
    if (!key.dir) throw new Error("A project skill needs its project folder.");
    return { layer: "project", name: key.name, dir: safeCanonicalAbs(key.dir) };
  }
  return { layer: "user", name: key.name };
}

function sameKey(a: SkillKey, b: SkillKey): boolean {
  if (a.layer === "user" || b.layer === "user") {
    return a.layer === "user" && b.layer === "user" && a.name === b.name;
  }
  return a.name === b.name && norm(a.dir) === norm(b.dir);
}

function keyOrder(a: SkillKey, b: SkillKey): number {
  if (a.layer !== b.layer) return a.layer < b.layer ? -1 : 1;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  const da = a.layer === "project" ? norm(a.dir) : "";
  const db = b.layer === "project" ? norm(b.dir) : "";
  return da < db ? -1 : da > db ? 1 : 0;
}

function sameKeyPair(aLow: SkillKey, aHigh: SkillKey, bLow: SkillKey, bHigh: SkillKey): boolean {
  return sameKey(aLow, bLow) && sameKey(aHigh, bHigh);
}

function requireAdmin(by: Approver): void {
  if (!countsAsPerson(by) || !by.scopes.includes("admin")) {
    throw new NotAPersonError("Only a person with admin access can change skill settings.");
  }
}

function mergeSetting(old: SkillSetting, change: Partial<SkillSetting>): SkillSetting {
  const next: SkillSetting = {};
  const use = "use" in change ? change.use : old.use;
  if (use !== undefined) next.use = use;
  const pinned = "pinned" in change ? change.pinned : old.pinned;
  if (pinned !== undefined) next.pinned = pinned;
  const acceptedHash = "acceptedHash" in change ? change.acceptedHash : old.acceptedHash;
  if (acceptedHash !== undefined) next.acceptedHash = acceptedHash;
  return next;
}

function version(key: SkillVersion): { key: SkillKey; hash: string } {
  return { key: keyOf(key), hash: key.hash };
}

export class SkillSettingsStore {
  private readonly lock: StoreLock;
  private readonly store: StoreFile<State>;

  constructor(stateDir: string, lock: StoreLock = skillStoreLock(stateDir)) {
    this.lock = lock;
    this.store = storeFile(stateDir, FILE, State, empty);
  }

  get(key: SkillKey): SkillSetting | null {
    const wanted = keyOf(key);
    const found = this.store.read().settings.find((entry) => sameKey(entry.key, wanted));
    return found ? { ...found.setting } : null;
  }

  set(key: SkillKey, change: Partial<SkillSetting>, by: Approver): SkillSetting {
    requireAdmin(by);
    const wanted = keyOf(key);
    const program = actingProgram(by);
    const state = this.store.update(this.lock, (current) => {
      const index = current.settings.findIndex((entry) => sameKey(entry.key, wanted));
      const old = index >= 0 ? current.settings[index]!.setting : {};
      const entry = {
        key: wanted,
        setting: mergeSetting(old, change),
        ...(program !== undefined ? { by: { clientId: by.clientId, name: by.name, program, actsAsUser: true as const } } : {}),
      };
      const settings =
        index >= 0
          ? current.settings.map((item, i) => (i === index ? entry : item))
          : [...current.settings, entry].sort((x, y) => keyOrder(x.key, y.key));
      return { ...current, settings };
    });
    return { ...state.settings.find((entry) => sameKey(entry.key, wanted))!.setting };
  }

  list(): SkillSettingRecord[] {
    return this.store
      .read()
      .settings.map((entry) => ({ key: entry.key, setting: { ...entry.setting } }))
      .sort((x, y) => keyOrder(x.key, y.key));
  }

  choose(a: SkillVersion, b: SkillVersion, winner: SkillVersion, by: Approver): void {
    requireAdmin(by);
    const ka = keyOf(a);
    const kb = keyOf(b);
    if (sameKey(ka, kb)) throw new Error("A choice needs two different skills.");
    const kw = keyOf(winner);
    if (!sameKey(kw, ka) && !sameKey(kw, kb)) {
      throw new Error("The picked skill is not one of the two skills.");
    }
    const [low, high] = keyOrder(ka, kb) <= 0 ? [a, b] : [b, a];
    const program = actingProgram(by);
    const entry: z.infer<typeof StoredChoice> = {
      a: version(low),
      b: version(high),
      winner: sameKey(kw, keyOf(low)) ? "a" : "b",
      by: { clientId: by.clientId, name: by.name, ...(program !== undefined ? { program, actsAsUser: true as const } : {}) },
      at: new Date().toISOString(),
    };
    this.store.update(this.lock, (current) => {
      // One choice per pair of skills, so an older winner cannot come back if
      // the content later returns to a hash it had before.
      const choices = current.choices.filter(
        (choice) => !sameKeyPair(choice.a.key, choice.b.key, entry.a.key, entry.b.key),
      );
      choices.push(entry);
      return { ...current, choices };
    });
  }

  chosen(a: SkillVersion, b: SkillVersion): SkillVersion | null {
    const ka = keyOf(a);
    const kb = keyOf(b);
    if (sameKey(ka, kb)) return null;
    const [low, high] = keyOrder(ka, kb) <= 0 ? [a, b] : [b, a];
    const lowKey = keyOf(low);
    const highKey = keyOf(high);
    const found = this.store
      .read()
      .choices.find((choice) => sameKeyPair(choice.a.key, choice.b.key, lowKey, highKey));
    if (!found) return null;
    if (found.a.hash !== low.hash || found.b.hash !== high.hash) return null;
    return found.winner === "a" ? low : high;
  }
}

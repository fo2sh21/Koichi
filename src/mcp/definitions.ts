import { unlinkSync } from "node:fs";
import { withStateLock } from "../outside/approvals-lock.ts";
import {
  definitionHash as hashDefinition,
  readDefinitionFile,
  serverDefinitionPath,
  writeDefinitionFile,
  type FileState,
  type StoredItem,
  type ToolMeta,
} from "./definitions-file.ts";
import type {
  McpDefinitionStore,
  McpListing,
  McpProtocol,
  McpRemembered,
  McpResourceInfo,
  McpToolDefinition,
  McpToolState,
  McpToolStatus,
} from "./types.ts";

export { definitionFilePath, definitionHash, MAX_DEFINITION_FILE_BYTES, mcpDefinitionsDir } from "./definitions-file.ts";

export const MAX_DECIDED_HASHES = 200;
export const MAX_ITEM_HASHES = 20;
export const REASON_NEW_TOOL = "new tool from the server";
export const REASON_CHANGED_TOOL = "changed since it was last checked";
export const REASON_TURNED_OFF = "turned off";
export const REASON_NOT_CHECKED = "not checked yet";
export const REASON_UNREADABLE = "earlier record could not be read";
export const REASON_NO_ACCEPTED = "no accepted tool to compare with";

/** True once a person accepted this exact definition, whatever its text check said. */
export function isAcceptedByPerson(state: McpToolState): boolean {
  return (state as McpToolState & { acceptedByPerson?: boolean }).acceptedByPerson === true;
}

type PersonAcceptingStore = McpDefinitionStore & {
  acceptAsPerson(server: string, itemHash: string, tool: string, defHash: string): boolean;
};

/** Records a person's acceptance of this exact definition and turns it on. Only for a person's answer. */
export function acceptMcpToolByPerson(
  store: McpDefinitionStore,
  server: string,
  itemHash: string,
  tool: string,
  defHash: string,
): boolean {
  const target = store as Partial<PersonAcceptingStore>;
  return typeof target.acceptAsPerson === "function" && target.acceptAsPerson(server, itemHash, tool, defHash);
}

function cloneDefinition(def: McpToolDefinition): McpToolDefinition {
  return structuredClone(def);
}

function uniqueTools(listing: McpListing): McpToolDefinition[] {
  const seen = new Map<string, McpToolDefinition>();
  for (const tool of listing.tools) seen.set(tool.name, cloneDefinition(tool));
  return [...seen.values()];
}

let seqClock = 0;
function nextSeq(metaList: ToolMeta[]): number {
  let max = seqClock;
  for (const meta of metaList) {
    for (const entry of [...meta.on, ...meta.off]) if (entry.seq !== undefined && entry.seq > max) max = entry.seq;
  }
  seqClock = max + 1;
  return seqClock;
}

function pruneHistory(metaList: ToolMeta[]): ToolMeta[] {
  for (const kind of ["on", "off"] as const) {
    const holders = metaList.flatMap((meta) => meta[kind].map((entry) => ({ meta, entry })));
    if (holders.length <= MAX_DECIDED_HASHES) continue;
    holders.sort((a, b) => (a.entry.seq ?? 0) - (b.entry.seq ?? 0));
    const drop = new Set(holders.slice(0, holders.length - MAX_DECIDED_HASHES).map(({ entry }) => entry));
    for (const meta of metaList) {
      if (kind === "on") meta.on = meta.on.filter((item) => !drop.has(item));
      else meta.off = meta.off.filter((item) => !drop.has(item));
    }
  }
  return metaList.filter((meta) => meta.on.length > 0 || meta.off.length > 0);
}

function pruneItems(items: StoredItem[]): StoredItem[] {
  return items.length <= MAX_ITEM_HASHES ? items : items.slice(items.length - MAX_ITEM_HASHES);
}

function seqField(old: { seq?: number } | undefined, seq?: number): { seq?: number } {
  const value = seq ?? old?.seq;
  return value === undefined ? {} : { seq: value };
}

function touchOn(
  meta: ToolMeta,
  hash: string,
  textChecked: boolean,
  definition: McpToolDefinition,
  seq?: number,
  acceptedByPerson?: boolean,
): void {
  const old = meta.on.find((entry) => entry.hash === hash);
  const person = old?.acceptedByPerson === true || acceptedByPerson === true;
  const record = { hash, textChecked: old?.textChecked || textChecked, ...(person ? { acceptedByPerson: true } : {}), ...seqField(old, seq) };
  meta.on = [...meta.on.filter((entry) => entry.hash !== hash), record];
  meta.off = meta.off.filter((entry) => entry.hash !== hash);
  meta.lastOn = definition;
}

function touchOff(
  meta: ToolMeta,
  hash: string,
  reason: string,
  textChecked: boolean,
  seq?: number,
  acceptedByPerson?: boolean,
): void {
  const old = meta.off.find((entry) => entry.hash === hash);
  const person = old?.acceptedByPerson === true || acceptedByPerson === true;
  const record = { hash, reason, textChecked: old?.textChecked || textChecked, ...(person ? { acceptedByPerson: true } : {}), ...seqField(old, seq) };
  meta.off = [...meta.off.filter((entry) => entry.hash !== hash), record];
  meta.on = meta.on.filter((entry) => entry.hash !== hash);
}

function clearDecided(meta: ToolMeta, hash: string): void {
  meta.on = meta.on.filter((entry) => entry.hash !== hash);
  meta.off = meta.off.filter((entry) => entry.hash !== hash);
}

function lastOnOf(meta: ToolMeta, previous: McpToolState | undefined): McpToolDefinition | undefined {
  if (meta.lastOn !== undefined) return meta.lastOn;
  if (previous?.status === "on") return previous.definition;
  return previous?.previous;
}

function makeState(input: {
  definition: McpToolDefinition;
  defHash: string;
  status: McpToolStatus;
  textChecked: boolean;
  acceptedByPerson?: boolean;
  reason?: string;
  previous?: McpToolDefinition;
}): McpToolState {
  const state: McpToolState & { acceptedByPerson?: boolean } = {
    definition: input.definition,
    defHash: input.defHash,
    status: input.status,
    textChecked: input.textChecked,
  };
  if (input.acceptedByPerson === true) state.acceptedByPerson = true;
  if (input.reason !== undefined) state.reason = input.reason;
  if (input.previous !== undefined) state.previous = input.previous;
  return state;
}

function buildRemembered(server: string, itemHash: string, listing: McpListing, tools: McpToolState[], at: string): McpRemembered {
  const remembered: McpRemembered = {
    server,
    itemHash,
    protocol: listing.protocol as McpProtocol,
    tools,
    resources: listing.resources.map((resource: McpResourceInfo) => structuredClone(resource)),
    at,
  };
  if (listing.guide !== undefined) remembered.guide = listing.guide;
  return remembered;
}

function buildBaseline(server: string, itemHash: string, listing: McpListing, at: string): StoredItem {
  const tools: McpToolState[] = [];
  const meta: ToolMeta[] = [];
  let seq = nextSeq([]);
  for (const def of uniqueTools(listing)) {
    const hash = hashDefinition(def);
    tools.push(makeState({ definition: def, defHash: hash, status: "on", textChecked: false }));
    meta.push({ tool: def.name, on: [{ hash, textChecked: false, seq: seq++ }], off: [], lastOn: def });
  }
  return { remembered: buildRemembered(server, itemHash, listing, tools, at), meta: pruneHistory(meta) };
}

function buildUnreadable(server: string, itemHash: string, listing: McpListing, at: string): StoredItem {
  const tools = uniqueTools(listing).map((def) =>
    makeState({ definition: def, defHash: hashDefinition(def), status: "unchecked", textChecked: false, reason: REASON_UNREADABLE }),
  );
  return { remembered: buildRemembered(server, itemHash, listing, tools, at), meta: [] };
}

function buildLater(server: string, itemHash: string, listing: McpListing, prior: StoredItem, at: string): StoredItem {
  const metaMap = new Map<string, ToolMeta>();
  for (const entry of prior.meta) metaMap.set(entry.tool, structuredClone(entry));
  const previousStates = new Map<string, McpToolState>();
  for (const state of prior.remembered.tools) previousStates.set(state.definition.name, state);

  nextSeq(prior.meta);
  const tools: McpToolState[] = [];
  for (const def of uniqueTools(listing)) {
    const hash = hashDefinition(def);
    const prev = previousStates.get(def.name);
    const seenBefore = metaMap.has(def.name);
    const meta = metaMap.get(def.name) ?? { tool: def.name, on: [], off: [] };
    metaMap.set(def.name, meta);
    const lastOn = lastOnOf(meta, prev);

    if (prev && prev.defHash === hash) {
      const person = isAcceptedByPerson(prev);
      const state = makeState({
        definition: def,
        defHash: hash,
        status: prev.status,
        textChecked: prev.textChecked,
        acceptedByPerson: person,
        ...(prev.reason !== undefined ? { reason: prev.reason } : {}),
        ...(prev.previous !== undefined ? { previous: prev.previous } : {}),
      });
      if (state.status === "on") touchOn(meta, hash, state.textChecked, def, undefined, person);
      else if (state.status === "off") {
        state.reason = state.reason ?? REASON_TURNED_OFF;
        touchOff(meta, hash, state.reason, state.textChecked, undefined, person);
      } else if (meta.on.some((entry) => entry.hash === hash) || meta.off.some((entry) => entry.hash === hash)) {
        clearDecided(meta, hash);
      }
      tools.push(state);
      continue;
    }

    const offEntry = meta.off.find((entry) => entry.hash === hash);
    const onEntry = meta.on.find((entry) => entry.hash === hash);
    if (offEntry) {
      const person = offEntry.acceptedByPerson === true;
      touchOff(meta, hash, offEntry.reason, offEntry.textChecked, undefined, person);
      tools.push(makeState({
        definition: def,
        defHash: hash,
        status: "off",
        textChecked: offEntry.textChecked,
        acceptedByPerson: person,
        reason: offEntry.reason,
        ...(lastOn !== undefined ? { previous: lastOn } : {}),
      }));
    } else if (onEntry) {
      const person = onEntry.acceptedByPerson === true;
      touchOn(meta, hash, onEntry.textChecked, def, undefined, person);
      tools.push(makeState({ definition: def, defHash: hash, status: "on", textChecked: onEntry.textChecked, acceptedByPerson: person }));
    } else {
      if (lastOn !== undefined) meta.lastOn = lastOn;
      tools.push(makeState({
        definition: def,
        defHash: hash,
        status: "unchecked",
        textChecked: false,
        reason: prev || seenBefore ? REASON_CHANGED_TOOL : REASON_NEW_TOOL,
        ...(lastOn !== undefined ? { previous: lastOn } : {}),
      }));
    }
  }
  return { remembered: buildRemembered(server, itemHash, listing, tools, at), meta: pruneHistory([...metaMap.values()]) };
}

function withToolMeta(item: StoredItem, tool: string, meta: ToolMeta): ToolMeta[] {
  return item.meta.some((entry) => entry.tool === tool)
    ? item.meta.map((entry) => (entry.tool === tool ? meta : entry))
    : [...item.meta, meta].sort((a, b) => (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0));
}

function withDefinitionsLock<T>(stateDir: string, fn: () => T): T {
  return withStateLock(
    stateDir,
    "mcp-definitions.lock",
    "server tool definitions are locked by another Koichi process; try again in a moment",
    fn,
  );
}

function tooBig(server: string): Error {
  return new Error(`the tool list of ${server} is too big to remember`);
}

export function openDefinitionStore(stateDir: string, now: () => Date = () => new Date()): McpDefinitionStore {
  function loadState(path: string): FileState | null {
    const read = readDefinitionFile(path);
    return read.kind === "ok" ? read.state : null;
  }

  function updateItem(server: string, itemHash: string, change: (item: StoredItem) => StoredItem | null): boolean {
    const path = serverDefinitionPath(stateDir, server);
    if (!path) return false;
    return withDefinitionsLock(stateDir, () => {
      const state = loadState(path);
      if (!state) return false;
      const index = state.items.findIndex((item) => item.remembered.itemHash === itemHash);
      if (index < 0) return false;
      const next = change(state.items[index]!);
      if (!next) return false;
      next.meta = pruneHistory(next.meta);
      const items = pruneItems(state.items.map((item, i) => (i === index ? next : item)));
      if (!writeDefinitionFile(path, { version: 1, items })) throw tooBig(server);
      return true;
    });
  }

  const store: PersonAcceptingStore = {
    get(server, itemHash) {
      const path = serverDefinitionPath(stateDir, server);
      if (!path) return undefined;
      const state = loadState(path);
      if (!state) return undefined;
      return pruneItems(state.items).find((item) => item.remembered.itemHash === itemHash)?.remembered;
    },

    remember(server, itemHash, listing) {
      const path = serverDefinitionPath(stateDir, server);
      if (!path) throw new Error("the server name is not valid");
      if (typeof itemHash !== "string" || itemHash.length === 0) throw new Error("the server item hash is missing");
      return withDefinitionsLock(stateDir, () => {
        const read = readDefinitionFile(path);
        const state: FileState = read.kind === "ok" ? read.state : { version: 1, items: [] };
        const index = state.items.findIndex((item) => item.remembered.itemHash === itemHash);
        const at = now().toISOString();
        const next = index < 0
          ? read.kind === "unreadable"
            ? buildUnreadable(server, itemHash, listing, at)
            : buildBaseline(server, itemHash, listing, at)
          : buildLater(server, itemHash, listing, state.items[index]!, at);
        next.meta = pruneHistory(next.meta);
        const rest = index < 0 ? state.items : state.items.filter((_, i) => i !== index);
        const items = pruneItems([...rest, next]);
        if (!writeDefinitionFile(path, { version: 1, items })) throw tooBig(server);
        return next.remembered;
      });
    },

    setStatus(server, itemHash, tool, defHash, status, reason) {
      return updateItem(server, itemHash, (item) => {
        const index = item.remembered.tools.findIndex((entry) => entry.definition.name === tool);
        if (index < 0) return null;
        const current = item.remembered.tools[index]!;
        if (current.defHash !== defHash) return null;
        const person = isAcceptedByPerson(current);
        const meta = structuredClone(item.meta.find((entry) => entry.tool === tool) ?? { tool, on: [], off: [] });
        let nextReason: string | undefined;
        if (status === "on") {
          touchOn(meta, defHash, current.textChecked, current.definition, nextSeq(item.meta), person);
        } else if (status === "off") {
          nextReason = reason ?? (current.status === "off" ? current.reason : undefined) ?? REASON_TURNED_OFF;
          touchOff(meta, defHash, nextReason, current.textChecked, nextSeq(item.meta), person);
        } else {
          nextReason = reason ?? (current.status === "unchecked" ? current.reason : undefined) ?? REASON_NOT_CHECKED;
          clearDecided(meta, defHash);
        }
        const nextState = makeState({
          definition: current.definition,
          defHash: current.defHash,
          status,
          textChecked: current.textChecked,
          acceptedByPerson: person,
          ...(nextReason !== undefined ? { reason: nextReason } : {}),
          ...(current.status !== "on" && current.previous !== undefined && status !== "on" ? { previous: current.previous } : {}),
        });
        const tools = item.remembered.tools.map((entry, i) => (i === index ? nextState : entry));
        return { remembered: { ...item.remembered, tools }, meta: withToolMeta(item, tool, meta) };
      });
    },

    markTextChecked(server, itemHash, tool, defHash) {
      return updateItem(server, itemHash, (item) => {
        const index = item.remembered.tools.findIndex((entry) => entry.definition.name === tool);
        if (index < 0) return null;
        const current = item.remembered.tools[index]!;
        if (current.defHash !== defHash) return null;
        if (current.textChecked) return item;
        const meta = structuredClone(item.meta.find((entry) => entry.tool === tool) ?? { tool, on: [], off: [] });
        meta.on = meta.on.map((entry) => (entry.hash === defHash ? { ...entry, textChecked: true } : entry));
        meta.off = meta.off.map((entry) => (entry.hash === defHash ? { ...entry, textChecked: true } : entry));
        const tools = item.remembered.tools.map((entry, i) => (i === index ? { ...current, textChecked: true } : entry));
        return { remembered: { ...item.remembered, tools }, meta: withToolMeta(item, tool, meta) };
      });
    },

    acceptAsPerson(server, itemHash, tool, defHash) {
      return updateItem(server, itemHash, (item) => {
        const index = item.remembered.tools.findIndex((entry) => entry.definition.name === tool);
        if (index < 0) return null;
        const current = item.remembered.tools[index]!;
        if (current.defHash !== defHash) return null;
        const meta = structuredClone(item.meta.find((entry) => entry.tool === tool) ?? { tool, on: [], off: [] });
        touchOn(meta, defHash, current.textChecked, current.definition, nextSeq(item.meta), true);
        const nextState = makeState({
          definition: current.definition,
          defHash: current.defHash,
          status: "on",
          textChecked: current.textChecked,
          acceptedByPerson: true,
        });
        const tools = item.remembered.tools.map((entry, i) => (i === index ? nextState : entry));
        return { remembered: { ...item.remembered, tools }, meta: withToolMeta(item, tool, meta) };
      });
    },

    forget(server) {
      const path = serverDefinitionPath(stateDir, server);
      if (!path) return;
      withDefinitionsLock(stateDir, () => {
        try {
          unlinkSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
        }
      });
    },
  };
  return store;
}

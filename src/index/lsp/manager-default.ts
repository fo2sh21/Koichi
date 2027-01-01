import type { NewDiagnosticsResult } from "./diff.ts";
import type {
  AfterInput,
  BaselineToken,
  BeforeInput,
  FileChange,
  LspFailedEvent,
  LspServerStatus,
  TouchInput,
} from "./manager-docs.ts";
import { LspManager } from "./manager.ts";

let defaultManager: LspManager | null = null;
let closingDefault: Promise<void> | null = null;
const defaultListeners = new Set<(event: LspFailedEvent) => void>();

function emitDefaultEvent(event: LspFailedEvent): void {
  for (const listener of [...defaultListeners]) {
    try {
      listener(event);
    } catch {}
  }
}

function ensureDefault(): LspManager {
  if (!defaultManager) defaultManager = new LspManager({ onEvent: emitDefaultEvent });
  return defaultManager;
}

export function onLanguageServerEvent(listener: (event: LspFailedEvent) => void): () => void {
  defaultListeners.add(listener);
  return () => {
    defaultListeners.delete(listener);
  };
}

export const touch = (input: TouchInput): void => {
  if (closingDefault) return;
  ensureDefault().touch(input);
};
export const before = (input: BeforeInput): Promise<BaselineToken | null> =>
  defaultManager ? defaultManager.before(input) : Promise.resolve(null);
export const after = (token: BaselineToken | null | undefined, input: AfterInput): Promise<NewDiagnosticsResult | null> =>
  defaultManager ? defaultManager.after(token, input) : Promise.resolve(null);
export const filesChanged = (root: string, changes: readonly FileChange[]): void => {
  defaultManager?.filesChanged(root, changes);
};
export const stopServer = (name: string, root: string, reason?: string): Promise<void> =>
  defaultManager ? defaultManager.stopServer(name, root, reason) : Promise.resolve();
export const stopServersByName = (name: string, reason?: string): Promise<void> =>
  defaultManager ? defaultManager.stopServersByName(name, reason) : Promise.resolve();
export const status = (): LspServerStatus[] => (defaultManager ? defaultManager.status() : []);
export function closeLanguageServers(): Promise<void> {
  if (closingDefault) return closingDefault;
  const mgr = defaultManager;
  defaultManager = null;
  let closing: Promise<void>;
  try {
    closing = mgr ? mgr.close() : Promise.resolve();
  } catch (err) {
    closing = Promise.reject(err);
  }
  const shared = closing.finally(() => {
    if (closingDefault === shared) closingDefault = null;
  });
  closingDefault = shared;
  return shared;
}

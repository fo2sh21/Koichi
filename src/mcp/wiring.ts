import { createCheckedFetch } from "../net/checked-fetch.ts";
import type { OutsideItem } from "../outside/item.ts";
import type { CheckedFetch, KeychainStore, McpLogin } from "./link.ts";
import {
  createQuietLogin,
  isLoopbackHostname,
  systemKeychain,
  type LoginIdentity,
} from "./login/index.ts";
import type { McpServerEntry } from "./types.ts";

export interface McpWiringOverrides {
  fetchFor?: (item: OutsideItem) => CheckedFetch;
  loginFor?: (entry: McpServerEntry) => McpLogin | undefined;
  keychain?: KeychainStore | null;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface McpWiringOptions extends McpWiringOverrides {
  stateDir: string;
  now?: () => number;
}

export interface McpWiring {
  fetchFor: (item: OutsideItem) => CheckedFetch;
  loginFor: (entry: McpServerEntry) => McpLogin | undefined;
  env: Readonly<Record<string, string | undefined>>;
}

export function mcpAddressHost(item: OutsideItem): string | undefined {
  if (item.run.type !== "http") return undefined;
  try {
    return new URL(item.run.url).host;
  } catch {
    return undefined;
  }
}

export function mcpFetchFor(item: OutsideItem): CheckedFetch {
  let allowLoopback = false;
  if (item.run.type === "http") {
    try {
      allowLoopback = isLoopbackHostname(new URL(item.run.url).hostname);
    } catch {
      allowLoopback = false;
    }
  }
  return createCheckedFetch({ allowLoopback });
}

export function mcpLoginIdentity(entry: McpServerEntry): LoginIdentity {
  const { item } = entry;
  if (item.run.type !== "http") throw new Error(`Server "${item.name}" has no address to log in to.`);
  return {
    server: item.name,
    address: item.run.url,
    layer: item.layer,
    ...(item.projectRoot ? { projectRoot: item.projectRoot } : {}),
  };
}

export function mcpLoginFor(opts: {
  stateDir: string;
  keychain: KeychainStore | null | undefined;
  fetchFor?: (item: OutsideItem) => CheckedFetch;
  now?: () => number;
}): (entry: McpServerEntry) => McpLogin | undefined {
  const fetchFor = opts.fetchFor ?? mcpFetchFor;
  return (entry) => {
    if (!opts.keychain || entry.item.run.type !== "http") return undefined;
    return createQuietLogin({
      identity: mcpLoginIdentity(entry),
      fetch: fetchFor(entry.item),
      keychain: opts.keychain,
      stateDir: opts.stateDir,
      ...(opts.now ? { now: opts.now } : {}),
    });
  };
}

export function createMcpWiring(opts: McpWiringOptions): McpWiring {
  const fetchFor = opts.fetchFor ?? mcpFetchFor;
  const keychain = opts.keychain === undefined ? systemKeychain() : opts.keychain;
  const loginFor = opts.loginFor ?? mcpLoginFor({
    stateDir: opts.stateDir,
    keychain,
    fetchFor,
    ...(opts.now ? { now: opts.now } : {}),
  });
  return {
    fetchFor,
    loginFor,
    env: opts.env ?? process.env,
  };
}

export function mcpWiringOverrides(
  opts: McpWiringOptions,
): Pick<McpWiring, "fetchFor" | "loginFor" | "env"> | Record<string, never> {
  if (
    !opts.fetchFor &&
    !opts.loginFor &&
    opts.keychain === undefined &&
    opts.env === undefined &&
    opts.now === undefined
  ) {
    return {};
  }
  return createMcpWiring(opts);
}

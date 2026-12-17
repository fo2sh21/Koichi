import { defaultRegistry, type ToolRegistry } from "../../tools/registry.ts";

/** The one place a run falls back to the built-in registry: callers that pin nothing (tests, scripts) get the base set. */
export function withEntryRegistry<T extends { registry?: ToolRegistry }>(opts: T): T & { registry: ToolRegistry } {
  return { ...opts, registry: opts.registry ?? defaultRegistry() };
}

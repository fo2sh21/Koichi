import pkg from "../../package.json" with { type: "json" };

function pickVersion(raw: unknown): string {
  if (typeof raw === "object" && raw !== null && "version" in raw) {
    const v = (raw as { version?: unknown }).version;
    if (typeof v === "string" && v !== "") return v;
  }
  return "0.0.0";
}

export const KOICHI_VERSION: string = pickVersion(pkg);

function pickEngine(raw: unknown, name: "bun" | "node"): string | null {
  if (typeof raw !== "object" || raw === null || !("engines" in raw)) return null;
  const engines = (raw as { engines?: unknown }).engines;
  if (typeof engines !== "object" || engines === null) return null;
  const v = (engines as Record<string, unknown>)[name];
  return typeof v === "string" ? v : null;
}

export const KOICHI_ENGINES: { bun: string | null; node: string | null } = {
  bun: pickEngine(pkg, "bun"),
  node: pickEngine(pkg, "node"),
};

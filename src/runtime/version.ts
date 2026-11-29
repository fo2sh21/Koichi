import pkg from "../../package.json" with { type: "json" };

function pickVersion(raw: unknown): string {
  if (typeof raw === "object" && raw !== null && "version" in raw) {
    const v = (raw as { version?: unknown }).version;
    if (typeof v === "string" && v !== "") return v;
  }
  return "0.0.0";
}

export const KOICHI_VERSION: string = pickVersion(pkg);

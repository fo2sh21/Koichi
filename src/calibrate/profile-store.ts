import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { containedIn } from "../tools/contracts.ts";
import type { CalibratedFields, ProbeResult } from "./types.ts";

export interface CalibratedProfileFile {
  version: 1;
  hypothesis: true;
  provider: string;
  model: string;
  baseUrl: string;
  harnessVersion: string;
  probedAt: string;
  fields: CalibratedFields;
  observed: Record<string, unknown>;
  results: Record<string, ProbeResult>;
}

export interface WriteCalibratedProfileInput {
  baseUrl: string;
  probedAt: string;
  fields: CalibratedFields;
  observed: Record<string, unknown>;
  results: Record<string, ProbeResult>;
  harnessVersion?: string;
}

export type ReadProfileOptions =
  | ((message: string) => void)
  | { warn?: (message: string) => void };

const PACKAGE_JSON_PATH = fileURLToPath(new URL("../../package.json", import.meta.url));
let cachedHarnessVersion: string | undefined;

function readHarnessVersion(): string {
  if (cachedHarnessVersion !== undefined) return cachedHarnessVersion;
  try {
    const raw = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8")) as { version?: unknown };
    cachedHarnessVersion = typeof raw.version === "string" && raw.version !== "" ? raw.version : "0.0.0";
  } catch {
    cachedHarnessVersion = "0.0.0";
  }
  return cachedHarnessVersion;
}

function encodeSegment(raw: string): string {
  if (!raw) throw new Error("profile segment cannot be empty");
  if (raw === ".") return "%2E";
  // Encode `..` and trailing `.` explicitly because encodeURIComponent leaves dots intact.
  return encodeURIComponent(raw)
    .replace(/\*/g, "%2A")
    .replace(/\.\./g, "%2E%2E")
    .replace(/\.$/, "%2E");
}

function resolveProfilePath(stateDir: string, provider: string, model: string): string {
  const profilesRoot = resolve(stateDir, "profiles");
  const providerDir = resolve(profilesRoot, encodeSegment(provider));
  const filePath = resolve(providerDir, `${encodeSegment(model)}.json`);
  if (!containedIn(profilesRoot, providerDir) || !containedIn(profilesRoot, filePath)) {
    throw new Error("profile path escaped profiles directory");
  }
  return filePath;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function writeCalibratedProfile(
  stateDir: string,
  provider: string,
  model: string,
  data: WriteCalibratedProfileInput,
): string {
  const filePath = resolveProfilePath(stateDir, provider, model);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const payload: CalibratedProfileFile = {
    version: 1,
    hypothesis: true,
    provider,
    model,
    baseUrl: data.baseUrl,
    harnessVersion: data.harnessVersion ?? readHarnessVersion(),
    probedAt: data.probedAt,
    fields: data.fields,
    observed: data.observed,
    results: data.results,
  };

  const tmpPath = join(dir, `.tmp-profile-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  return filePath;
}

export function readCalibratedProfile(
  stateDir: string,
  provider: string,
  model: string,
  opts?: ReadProfileOptions,
): CalibratedProfileFile | null {
  const warn = typeof opts === "function" ? opts : (opts?.warn ?? ((msg: string) => console.warn(msg)));
  let filePath: string;
  try {
    filePath = resolveProfilePath(stateDir, provider, model);
  } catch {
    return null;
  }

  if (!existsSync(filePath)) return null;

  let rawText: string;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      warn(`calibrated profile is not a regular file: ${filePath}`);
      return null;
    }
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return null;
    warn(`failed to read calibrated profile: ${filePath}`);
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    warn(`malformed calibrated profile JSON: ${filePath}`);
    return null;
  }

  if (!isRecord(parsed)) {
    warn(`malformed calibrated profile object: ${filePath}`);
    return null;
  }

  if (typeof parsed.version !== "number") {
    warn(`malformed calibrated profile version: ${filePath}`);
    return null;
  }

  if (parsed.version !== 1) {
    return null;
  }

  if (
    parsed.hypothesis !== true ||
    typeof parsed.provider !== "string" ||
    typeof parsed.model !== "string" ||
    typeof parsed.baseUrl !== "string" ||
    typeof parsed.harnessVersion !== "string" ||
    typeof parsed.probedAt !== "string" ||
    !isRecord(parsed.fields) ||
    !isRecord(parsed.observed) ||
    !isRecord(parsed.results)
  ) {
    warn(`malformed calibrated profile fields: ${filePath}`);
    return null;
  }

  return parsed as unknown as CalibratedProfileFile;
}

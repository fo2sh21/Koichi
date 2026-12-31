import { createRequire } from "node:module";

export interface WindowsJob {
  terminate(): boolean;
}

interface JobApi {
  CreateJobObjectW(attributes: null, name: null): bigint;
  SetInformationJobObject(job: bigint, infoClass: number, info: Uint8Array, length: number): number;
  OpenProcess(access: number, inherit: number, pid: number): bigint;
  AssignProcessToJobObject(job: bigint, process: bigint): number;
  TerminateJobObject(job: bigint, code: number): number;
  CloseHandle(handle: bigint): number;
}

const requireHere = createRequire(import.meta.url);
const INFO_CLASS_JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_TERMINATE_AND_SET_QUOTA = 0x0101;

let loaded = false;
let api: JobApi | null = null;

function kernel32(): JobApi | null {
  if (loaded) return api;
  loaded = true;
  if (process.platform !== "win32" || typeof process.versions.bun !== "string") return null;
  if (process.arch !== "x64" && process.arch !== "arm64") return null;
  try {
    const { dlopen } = requireHere("bun:ffi") as {
      dlopen(path: string, fns: Record<string, { args: readonly string[]; returns: string }>): { symbols: unknown };
    };
    const library = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: ["ptr", "ptr"], returns: "u64" },
      SetInformationJobObject: { args: ["u64", "i32", "ptr", "u32"], returns: "i32" },
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
      AssignProcessToJobObject: { args: ["u64", "u64"], returns: "i32" },
      TerminateJobObject: { args: ["u64", "u32"], returns: "i32" },
      CloseHandle: { args: ["u64"], returns: "i32" },
    });
    api = library.symbols as JobApi;
  } catch {
    api = null;
  }
  return api;
}

function closeQuietly(k: JobApi, handle: bigint): void {
  try {
    k.CloseHandle(handle);
  } catch {}
}

export function jobFor(pid: number): WindowsJob | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const k = kernel32();
  if (k === null) return null;
  try {
    const job = k.CreateJobObjectW(null, null);
    if (job === 0n) return null;
    let assigned = false;
    let processHandle = 0n;
    try {
      const info = new Uint8Array(144);
      new DataView(info.buffer).setUint32(16, KILL_ON_JOB_CLOSE, true);
      if (k.SetInformationJobObject(job, INFO_CLASS_JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, info, info.length) === 0) return null;
      processHandle = k.OpenProcess(PROCESS_TERMINATE_AND_SET_QUOTA, 0, pid);
      if (processHandle === 0n) return null;
      assigned = k.AssignProcessToJobObject(job, processHandle) !== 0;
    } finally {
      if (processHandle !== 0n) closeQuietly(k, processHandle);
      if (!assigned) closeQuietly(k, job);
    }
    if (!assigned) return null;
    let result: boolean | null = null;
    return {
      terminate(): boolean {
        if (result === null) {
          try {
            result = k.TerminateJobObject(job, 1) !== 0;
          } catch {
            result = false;
          }
          closeQuietly(k, job);
        }
        return result;
      },
    };
  } catch {
    return null;
  }
}

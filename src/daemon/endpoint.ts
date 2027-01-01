import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_DIR } from "../core/app-name.ts";
import { initStateDir, isLockProcessRecordAlive, sha256Hex } from "../core/state-dir.ts";
import { isDaemonLockRecordLive, readDaemonLockRecord } from "./lock.ts";

export function resolveDaemonEndpoint(stateDirInput: string | undefined): string {
  const paths = initStateDir(stateDirInput);
  const app = APP_DIR.startsWith(".") ? APP_DIR.slice(1) : APP_DIR;
  const hash = sha256Hex(paths.stateDir).slice(0, 16);
  if (process.platform === "win32") return `\\\\.\\pipe\\${app}-${hash}`;
  const direct = join(paths.stateDir, "daemon.sock");
  if (Buffer.byteLength(direct, "utf8") <= 100) return direct;
  return join(tmpdir(), `${app}-${hash}.sock`);
}

export function readDaemonEndpoint(stateDirInput: string | undefined): string | null {
  const found = readDaemonLockRecord(stateDirInput);
  if (!found) return null;
  if (found.record.endpoint === "stdio") {
    return isDaemonLockRecordLive(found.record) ? found.record.endpoint : null;
  }
  if (!isLockProcessRecordAlive(found.record)) return null;
  return found.record.endpoint;
}

import { canonical } from "./listing.ts";
import { IndexService } from "./service.ts";

const open = new Map<string, IndexService>();

export function indexServiceFor(projectRoot: string, stateDir: string, opts: { watch?: boolean; workers?: number } = {}): IndexService {
  const key = `${canonical(projectRoot)}\n${canonical(stateDir)}`;
  let svc = open.get(key);
  if (!svc) {
    svc = IndexService.open(projectRoot, { stateDir, workers: opts.workers });
    if (opts.watch !== false) svc.startWatcher();
    open.set(key, svc);
  }
  return svc;
}

export async function closeIndexServices(): Promise<void> {
  const all = [...open.values()];
  open.clear();
  await Promise.all(all.map((s) => s.close()));
}

export async function closeIndexService(projectRoot: string, stateDir: string): Promise<void> {
  const key = `${canonical(projectRoot)}\n${canonical(stateDir)}`;
  const svc = open.get(key);
  if (!svc) return;
  open.delete(key);
  await svc.close();
}

export function existingIndexService(projectRoot: string, stateDir: string): IndexService | undefined {
  return open.get(`${canonical(projectRoot)}\n${canonical(stateDir)}`);
}

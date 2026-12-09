import { join } from "node:path";
import { DRIFT_DIR } from "./seed.ts";

export interface Job {
  variant: string;
  arm: string;
  rep: number;
  size: string;
  mode: string;
}

export function expand(spec: string): Job[] {
  const [variants, arms, reps, from, size, mode] = spec.split(":");
  const jobs: Job[] = [];
  for (let rep = Number(from); rep < Number(from) + Number(reps); rep++)
    for (const variant of variants!.split(","))
      for (const arm of arms!.split(",")) jobs.push({ variant, arm, rep, size: size!, mode: mode! });
  return jobs;
}

async function worker(slot: number, queue: Job[], size: string): Promise<void> {
  for (let job = queue.shift(); job; job = queue.shift()) {
    const p = Bun.spawn(["bun", join(DRIFT_DIR, "run.ts"), job.variant, job.arm, "1", String(job.rep), job.size, job.mode, String(slot)], { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    const last = out.trim().split("\n").filter((l) => l.startsWith("{")).pop() ?? `{"error":"no output","exit":${p.exitCode}}`;
    console.log(`[${size} s${slot}] ${last.slice(0, 300)}`);
  }
}

if (import.meta.main) {
  const [size = "large", slots = "4", ...specs] = process.argv.slice(2);
  const queue = specs.flatMap(expand).filter((j) => j.size === size);
  console.log(`${queue.length} jobs on ${slots} slots (${size})`);
  await Promise.all(Array.from({ length: Number(slots) }, (_, i) => worker(i + 1, queue, size)));
}

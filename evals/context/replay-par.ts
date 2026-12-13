import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { parseArms } from "./replay-arms.ts";
import { jobTag, planShard, parseShard, resumeDone } from "./replay-shard.ts";
import { replayOnce } from "./replay.ts";

if (import.meta.main) {
  const [sourceState, workDir, outPath, runsArg, armsArg = "nofold,fold", repsArg = "1", taskId = "ctx-long-16", shardArg = "0/1"] =
    process.argv.slice(2);
  if (!sourceState || !workDir || !outPath || !runsArg) {
    throw new Error("usage: replay-par.ts <state dir> <work dir> <out.jsonl> <turnRunId,...> [arms] [reps] [taskId] [shard/of]");
  }
  const arms = parseArms(armsArg);
  const reps = Number(repsArg);
  if (!Number.isInteger(reps) || reps < 1) throw new Error(`invalid reps "${repsArg}"; want a positive integer`);
  const { shard, of } = parseShard(shardArg);
  const done = existsSync(outPath) ? resumeDone(readFileSync(outPath, "utf8")) : new Set<string>();
  const jobs = planShard({ turnRunIds: runsArg.split(","), arms, reps, shard, of, done });
  console.log(`${done.size} done, shard ${shard}/${of} takes ${jobs.length} jobs`);
  for (const job of jobs) {
    let line: string;
    try {
      line = JSON.stringify(await replayOnce({ sourceState: sourceState!, workDir: workDir!, repo: "harness", taskId, ...job }));
    } catch (e) {
      line = JSON.stringify({ tag: jobTag(job), error: String(e instanceof Error ? e.message : e).slice(0, 500) });
    }
    console.log(line.slice(0, 200));
    appendFileSync(outPath!, `${line}\n`);
  }
}

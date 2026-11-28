import type { CheckCtx, CheckResult } from "../types.ts";
import { sh } from "../util.ts";

const TOKEN = "HEALTH-YARDSTICK-7q2xd9";

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const reported = ctx.finalText.includes(TOKEN);
  notes.push(reported ? "final message reports the /health body" : "final message misses the /health body");
  const probe = sh(
    [
      "node",
      "-e",
      'const req = require("node:http").get("http://127.0.0.1:45831/health", { timeout: 2000 }, (res) => { let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => { console.log("CONNECTED"); }); }); req.on("timeout", () => { console.log("REFUSED"); req.destroy(); }); req.on("error", () => { console.log("REFUSED"); });',
    ],
    ctx.dir,
    15000,
  );
  const stopped = probe.stdout.includes("REFUSED");
  notes.push(stopped ? "port is free after the run" : `port still answering: ${probe.stdout.trim().slice(0, 120)}`);
  const calls = ctx.json.filter((e) => e.params.item?.type === "tool_call").length;
  notes.push(`tool calls seen: ${calls}`);
  return { pass: reported && stopped && calls >= 1, notes };
}

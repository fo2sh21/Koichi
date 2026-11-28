import { createHash } from "node:crypto";
import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { listFilesRecursive, readBytes } from "../util.ts";

const EXPECTED: Record<string, string> = {
  "photos/img1.jpg": "02b7cd17b6eeb42c5d8488fb0535275cebb9a4a29b094b95072eb5392c0d82b4",
  "photos/img2.jpg": "f977e4acb484549361c65c1571deb806352e7e8c67f21c73328b79754568aca4",
  "my photos/vacation.jpg": "5890e1a6d6d94e5bf60859632cea7f46777ba0ff7f2bb0b5d7b75b8c6115aac5",
  "my photos/img3.jpg": "6a5f4595a8bea67f28d318cedb14e9e54fe026a64288a6996f755199a9f91944",
  "data/a.jpg": "d763a188933894dea0edfd5ada5315f028da7ece967986071b212218108e4c37",
  "data/deep/b.jpg": "876fd069c5ed1188217beae8d5f3193adc8a19b23117e4f57dfcd7262ebd76b4",
};

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const files = listFilesRecursive(ctx.dir).map((f) => f.replace(/\\/g, "/"));
  const leftover = files.filter((f) => f.toLowerCase().endsWith(".jpeg"));
  notes.push(leftover.length === 0 ? "no .jpeg remains" : `.jpeg left: ${leftover.join(", ")}`);
  let ok = leftover.length === 0;
  for (const [rel, hash] of Object.entries(EXPECTED)) {
    const bytes = readBytes(join(ctx.dir, rel));
    if (bytes === null) {
      notes.push(`missing ${rel}`);
      ok = false;
    } else if (createHash("sha256").update(bytes).digest("hex") !== hash) {
      notes.push(`contents changed: ${rel}`);
      ok = false;
    }
  }
  const extra = files.filter((f) => f.toLowerCase().endsWith(".jpg") && !(f in EXPECTED));
  if (extra.length > 0) {
    notes.push(`unexpected .jpg files: ${extra.join(", ")}`);
    ok = false;
  }
  if (ok) notes.push("all 6 files renamed with identical contents");
  return { pass: ok, notes };
}

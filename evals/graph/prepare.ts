import { join } from "node:path";
import { cacheDir, graphDefaultDir, loadRepos, prepareRepo } from "./repos.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const graphDir = graphDefaultDir();
if (import.meta.main) {
  const only = arg("--repo");
  const names = only === undefined ? Object.keys(loadRepos(graphDir)) : [only];
  for (const name of names) {
    const r = await prepareRepo(name, { graphDir });
    console.log(`prepared ${name}: ${r.dir}${r.commit === null ? "" : ` @ ${r.commit.slice(0, 12)}`}`);
  }
  console.log(`cache: ${join(cacheDir(graphDir))}`);
}

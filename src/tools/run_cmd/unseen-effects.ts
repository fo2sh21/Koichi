const START = String.raw`(?:^|[\s;&|(])`;
const END = String.raw`(?=$|[\s;&|)])`;
const QUOTED_BIN = (names: string) => String.raw`${START}["']?(?:[^\s"';&|()]*[\\/])?(?:${names})(?:\.exe|\.cmd|\.bat)?["']?${END}`;

const GIT = new RegExp(QUOTED_BIN("git"), "i");

const PACKAGE_MUTATION = new RegExp(
  String.raw`${START}["']?(?:[^\s"';&|()]*[\\/])?(?:npm|pnpm|yarn|bun|pip3?|uv|poetry|cargo|gem|composer|deno|go|dotnet)(?:\.exe|\.cmd)?["']?\s+` +
    String.raw`(?:install|i|add|ci|update|upgrade|up|remove|rm|uninstall|un|link|sync|get|fetch|restore|build|pack|publish|run\s+build)${END}`,
  "i",
);
const BARE_YARN = new RegExp(String.raw`${START}yarn\s*(?:$|[;&|])`, "i");

const BUILD_TOOL = new RegExp(QUOTED_BIN("make|cmake|ninja|gradle|gradlew|mvn|msbuild|webpack|esbuild|rollup|vite|tsup|swc|babel"), "i");
const TSC_EMIT = /(?:^|[\s;&|(])tsc(?:\.cmd)?(?=$|[\s;&|)])(?![^;&|]*--noEmit)/i;

const FILE_OPS = new RegExp(
  QUOTED_BIN("cp|mv|rm|rmdir|del|erase|mkdir|md|touch|ln|install|rsync|tar|unzip|7z|tee|wget|robocopy|xcopy|copy|move|ren|rename"),
  "i",
);
const PS_FILE_OPS = /\b(?:Out-File|Set-Content|Add-Content|New-Item|Remove-Item|Copy-Item|Move-Item|Rename-Item|Expand-Archive|Invoke-WebRequest)\b/i;
const CURL_OUT = /(?:^|[\s;&|(])curl(?:\.exe)?(?:\s[^;&|]*)?\s(?:-o|-O|--output|--remote-name)\b/;
const REDIRECT = /(?<![0-9&])>{1,2}(?!\s*&)(?!\s*(?:\/dev\/null|nul|\$null)(?=$|[\s;&|)]))|[0-9]>{1,2}(?!\s*&)(?!\s*(?:\/dev\/null|nul|\$null)(?=$|[\s;&|)]))/i;

// The tree snapshot skips .git, node_modules, dist and gitignored paths, so these commands can change state the no-change diff never sees.
export function mayChangeUnseenState(command: unknown): boolean {
  if (typeof command !== "string") return true;
  return [GIT, PACKAGE_MUTATION, BARE_YARN, BUILD_TOOL, TSC_EMIT, FILE_OPS, PS_FILE_OPS, CURL_OUT, REDIRECT].some((re) => re.test(command));
}

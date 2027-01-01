import type { EnvCheck, EnvContext } from "./types.ts";

const TS_SERVERS = new Set(["tsgo", "typescript", "typescript-language-server"]);

export function runLspChecks(ctx: EnvContext): EnvCheck[] {
  const lsp = ctx.lsp;
  if (!lsp) return [];
  const checks: EnvCheck[] = [];
  const failedByName = new Map(lsp.failed.map((f) => [f.name, f]));
  const configured = new Set(lsp.configured);

  let tsFound = false;
  let tsDisabled = false;
  let pyFound = false;

  for (const row of lsp.listings) {
    const tag = row.tested ? "" : " (untested)";
    const failed = failedByName.get(row.name);
    if (failed) {
      if (TS_SERVERS.has(row.name)) tsFound = true;
      if (row.name === "pyright") pyFound = true;
      checks.push({
        group: "setup",
        level: "warn",
        code: "lsp-failed",
        message: `language server ${row.name}${tag}: failed after ${failed.restarts} tries (${failed.reason ?? "unknown"})`,
      });
      continue;
    }
    if (row.status === "found") {
      if (TS_SERVERS.has(row.name)) tsFound = true;
      if (row.name === "pyright") pyFound = true;
      const version = row.version ? ` ${row.version}` : "";
      checks.push({
        group: "setup",
        level: "ok",
        code: "lsp-found",
        message: row.fromProject
          ? `language server ${row.name}${version}${tag}: found (${row.program}; the project's copy, used only after the folder is trusted)`
          : `language server ${row.name}${version}${tag}: found (${row.program})`,
      });
      continue;
    }
    if (row.status === "disabled") {
      if (TS_SERVERS.has(row.name)) tsDisabled = true;
      if (row.name === "pyright") pyFound = true;
      if (row.tested || configured.has(row.name)) {
        checks.push({
          group: "setup",
          level: "ok",
          code: "lsp-disabled",
          message: `language server ${row.name}${tag}: disabled`,
        });
      }
    }
  }

  const tsAllDisabled =
    tsDisabled &&
    !tsFound &&
    lsp.listings.filter((l) => TS_SERVERS.has(l.name)).every((l) => l.status === "disabled");
  if (!tsFound && !tsAllDisabled) {
    checks.push({
      group: "setup",
      level: "warn",
      code: "lsp-missing",
      message: "language server typescript: missing",
      fix: "install tsgo, tsc (TypeScript 7+), or typescript-language-server",
    });
  }

  const pyRow = lsp.listings.find((l) => l.name === "pyright");
  if (!pyFound && pyRow?.status === "missing") {
    checks.push({
      group: "setup",
      level: "warn",
      code: "lsp-missing",
      message: "language server pyright: missing",
      fix: "install pyright-langserver",
    });
  }

  return checks;
}

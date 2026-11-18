import { dirname, join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../core/app-name.ts";
import type { ProviderConfig } from "../config/operator.ts";
import { loadOperatorConfig, trustProjectConfig } from "../config/trust.ts";

export interface CliOperatorConfig {
  operatorInstructions?: string;
  providers?: Readonly<Record<string, ProviderConfig>>;
  fallback?: readonly string[];
  warnings: string[];
}

export function cliUserConfigPath(stateDir: string): string {
  return process.env[USER_CONFIG_ENV] || join(dirname(resolve(stateDir)), "config.json");
}

export function loadCliOperatorConfig(stateDir: string, projectRoot: string): CliOperatorConfig {
  const loaded = loadOperatorConfig({ stateDir, projectRoot, userPath: cliUserConfigPath(stateDir) });
  const warnings = [...loaded.warnings];
  if (loaded.untrustedProject) {
    const paths = loaded.untrustedProject.files.map((f) => f.path).join(", ");
    warnings.push(`project config not trusted, skipped: ${paths}. Run "cli.ts trust" in this project to use it.`);
  }
  return {
    ...(loaded.config.instructions ? { operatorInstructions: loaded.config.instructions } : {}),
    ...(loaded.config.providers ? { providers: loaded.config.providers } : {}),
    ...(loaded.config.fallback ? { fallback: loaded.config.fallback } : {}),
    warnings,
  };
}

export function trustCliProject(stateDir: string, projectRoot: string): { trusted: string[]; alreadyTrusted: boolean } {
  const loaded = loadOperatorConfig({ stateDir, projectRoot, userPath: cliUserConfigPath(stateDir) });
  if (!loaded.untrustedProject) return { trusted: [], alreadyTrusted: true };
  trustProjectConfig(stateDir, projectRoot, loaded.untrustedProject.sha256);
  return { trusted: loaded.untrustedProject.files.map((f) => f.path), alreadyTrusted: false };
}

import { dirname, join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "./app-name.ts";

export function userConfigPathForState(stateDir: string): string {
  return process.env[USER_CONFIG_ENV] || join(dirname(resolve(stateDir)), "config.json");
}

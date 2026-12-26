import { guideOutsideItems, type GuidesConfig } from "../config/guides.ts";
import { readConfigFile } from "../config/operator.ts";
import { GuideSet } from "../guides/service.ts";
import type { OutsideApprovals } from "../outside/approvals.ts";
import type { OutsideItem } from "../outside/item.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import { cliUserConfigPath } from "./operator-setup.ts";

export interface LoadedUserGuides {
  readonly guides: GuidesConfig;
  readonly definedIn: string;
}

export function loadUserGuides(stateDir: string, userPath?: string): LoadedUserGuides | null {
  const path = userPath ?? cliUserConfigPath(stateDir);
  const loaded = readConfigFile(path);
  const guides = loaded?.config.guides;
  if (!guides || Object.keys(guides).length === 0) return null;
  return { guides, definedIn: path };
}

export function openGuideSet(opts: {
  stateDir: string;
  guides: GuidesConfig;
  definedIn: string;
  approvals?: OutsideApprovals;
  launcher?: OutsideLauncher;
  env?: NodeJS.ProcessEnv;
}): GuideSet {
  return new GuideSet({
    stateDir: opts.stateDir,
    guides: opts.guides,
    definedIn: opts.definedIn,
    ...(opts.approvals ? { approvals: opts.approvals } : {}),
    ...(opts.launcher ? { launcher: opts.launcher } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  });
}

export function guideOutsideItemsForState(stateDir: string, userPath?: string): OutsideItem[] {
  const loaded = loadUserGuides(stateDir, userPath);
  if (!loaded) return [];
  return guideOutsideItems(loaded.guides, loaded.definedIn);
}

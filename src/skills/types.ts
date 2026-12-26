export type SkillLayer = "user" | "project";
export type SkillUse = "automatic" | "manual" | "off";

export interface SkillWarning {
  path: string;
  message: string;
}

export interface Skill {
  name: string;
  layer: SkillLayer;
  dir: string;
  description: string;
  body: string;
  raw: string;
  hash: string;
  textOnly: boolean;
  manualOnly: boolean;
  allowedTools: string[];
  requiresTools: string[];
  paths: string[];
  argumentHint?: string;
}

export interface SkillFinding {
  kind: string;
  quote: string;
}

export interface SkillCheck {
  hash: string;
  outcome: "clean" | "flagged" | "unchecked";
  findings: SkillFinding[];
  model: string;
  at: string;
}

export interface SkillPair {
  a: string;
  b: string;
  sameJob: boolean;
  contradict: boolean;
  why: string;
  model: string;
  at: string;
}

export interface SkillSetting {
  use?: SkillUse;
  pinned?: boolean;
  acceptedHash?: string;
}

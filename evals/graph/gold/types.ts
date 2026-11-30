export interface GoldDef {
  file: string;
  name: string;
  kind: string;
  line: number;
  endLine: number;
  container?: string;
  local: boolean;
}

export interface GoldRef {
  file: string;
  line: number;
  col: number;
}

export interface GoldSymbol {
  def: GoldDef;
  refs: GoldRef[];
}

export interface GoldSet {
  repo: string;
  commit: string;
  language: string;
  source: string;
  generatedAt: string;
  files: string[];
  defs: GoldDef[];
  sampled: GoldSymbol[];
}

export const GOLD_KINDS = [
  "class",
  "interface",
  "type",
  "enum",
  "function",
  "method",
  "field",
  "constant",
  "variable",
  "module",
  "namespace",
  "property",
  "constructor",
] as const;

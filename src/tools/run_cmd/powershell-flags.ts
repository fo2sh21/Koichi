export interface PowerShellParam {
  name: string;
  takesValue: boolean;
}

const PARAMS: PowerShellParam[] = [
  { name: "file", takesValue: true },
  { name: "command", takesValue: true },
  { name: "encodedcommand", takesValue: true },
  { name: "encodedarguments", takesValue: true },
  { name: "executionpolicy", takesValue: true },
  { name: "version", takesValue: true },
  { name: "windowstyle", takesValue: true },
  { name: "workingdirectory", takesValue: true },
  { name: "configurationname", takesValue: true },
  { name: "configurationfile", takesValue: true },
  { name: "inputformat", takesValue: true },
  { name: "outputformat", takesValue: true },
  { name: "psconsolefile", takesValue: true },
  { name: "noprofile", takesValue: false },
  { name: "noninteractive", takesValue: false },
  { name: "nologo", takesValue: false },
  { name: "noexit", takesValue: false },
  { name: "sta", takesValue: false },
  { name: "mta", takesValue: false },
];

const ALIASES: Record<string, string> = {
  f: "file",
  c: "command",
  ec: "encodedcommand",
  ea: "encodedarguments",
};

function byName(name: string): PowerShellParam {
  return PARAMS.find((p) => p.name === name)!;
}

export function matchPowerShellParam(flag: string): PowerShellParam | null {
  const lower = flag.toLowerCase();
  const aliased = ALIASES[lower];
  if (aliased !== undefined) return byName(aliased);
  let found: PowerShellParam | null = null;
  for (const p of PARAMS) {
    if (!p.name.startsWith(lower)) continue;
    if (p.name === lower) return p;
    if (found !== null) return null;
    found = p;
  }
  return found;
}

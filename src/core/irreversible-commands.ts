function commandParts(command: string): string[][] {
  const parts: string[][] = [];
  let cur: string[] = [];
  let tok = "";
  let quote: string | null = null;
  const pushTok = () => {
    if (tok.length > 0) cur.push(tok);
    tok = "";
  };
  const pushPart = () => {
    pushTok();
    if (cur.length > 0) parts.push(cur);
    cur = [];
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else tok += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tok += "\u0000";
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      pushPart();
      continue;
    }
    if (ch === " " || ch === "\t") {
      pushTok();
      continue;
    }
    tok += ch;
  }
  pushPart();
  return parts.map((p) => p.filter((t) => !t.startsWith("\u0000") || t.length > 1).map((t) => t.replace(/\u0000/g, "")));
}

function exeName(tok: string | undefined): string {
  if (!tok) return "";
  const base = tok.split(/[\\/]/).pop() ?? tok;
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");
}

const INSTALL_VERBS: Record<string, readonly string[]> = {
  npm: ["install", "i", "add", "ci"],
  pnpm: ["install", "i", "add"],
  yarn: ["install", "add"],
  bun: ["install", "i", "add"],
  pip: ["install"],
  pip3: ["install"],
  poetry: ["install", "add"],
  cargo: ["install", "add"],
  go: ["install", "get"],
  gem: ["install"],
  brew: ["install"],
  apt: ["install"],
  "apt-get": ["install"],
  winget: ["install"],
  choco: ["install"],
};

function stripPrefix(words: string[]): string[] {
  let i = 0;
  while (i < words.length && (words[i] === "sudo" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!))) i++;
  return words.slice(i);
}

export function isPackageInstall(command: string): boolean {
  for (const raw of commandParts(command)) {
    const words = stripPrefix(raw);
    let exe = exeName(words[0]);
    let rest = words.slice(1);
    if (exe === "uv" && rest[0] === "pip") {
      exe = "pip";
      rest = rest.slice(1);
    }
    if ((exe === "python" || exe === "python3" || exe === "py") && rest[0] === "-m" && (rest[1] === "pip" || rest[1] === "pip3")) {
      exe = "pip";
      rest = rest.slice(2);
    }
    if (exe === "yarn" && rest.length === 0) return true;
    const verbs = INSTALL_VERBS[exe];
    if (!verbs) continue;
    const verb = rest.find((w) => !w.startsWith("-"));
    if (verb !== undefined && verbs.includes(verb)) return true;
  }
  return false;
}

export function isGitPush(command: string): boolean {
  for (const raw of commandParts(command)) {
    const words = stripPrefix(raw);
    if (exeName(words[0]) !== "git") continue;
    let i = 1;
    while (i < words.length && words[i]!.startsWith("-")) {
      if (words[i] === "-C" || words[i] === "-c") i++;
      i++;
    }
    if (words[i] === "push") return true;
  }
  return false;
}

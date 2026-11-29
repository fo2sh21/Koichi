import type { EnvCheck, EnvContext } from "./types.ts";

function termName(ctx: EnvContext): string {
  const program = (ctx.env.TERM_PROGRAM ?? "").trim();
  if (program.length > 0) return program;
  if ((ctx.env.WT_SESSION ?? "").length > 0) return "Windows Terminal";
  return (ctx.env.TERM ?? "").trim();
}

export function checkTerm(ctx: EnvContext): EnvCheck {
  const term = (ctx.env.TERM ?? "").trim();
  if (term.length === 0) {
    if (ctx.platform === "win32") return { group: "terminal", level: "ok", code: "term", message: "TERM unset (normal on Windows)" };
    return {
      group: "terminal",
      level: "warn",
      code: "term-missing",
      message: "TERM is not set",
      fix: "export TERM=xterm-256color (or your terminal's entry)",
    };
  }
  return { group: "terminal", level: "ok", code: "term", message: `TERM=${term}` };
}

export function checkTerminalId(ctx: EnvContext): EnvCheck {
  const program = (ctx.env.TERM_PROGRAM ?? "").trim();
  if (program.length > 0) return { group: "terminal", level: "ok", code: "terminal-id", message: `${program}` };
  if ((ctx.env.WT_SESSION ?? "").length > 0) {
    return { group: "terminal", level: "ok", code: "terminal-id", message: "Windows Terminal (WT_SESSION)" };
  }
  if (!ctx.isTTY) return { group: "terminal", level: "ok", code: "terminal-id", message: "unknown (not a TTY)" };
  return {
    group: "terminal",
    level: "warn",
    code: "terminal-unknown",
    message: `unknown (TERM=${(ctx.env.TERM ?? "").trim() || "unset"})`,
    fix: "set TERM_PROGRAM so doctor can verify sync and colour support",
  };
}

export function colorDepthGuess(ctx: EnvContext): { depth: "truecolor" | "256" | "16"; reason: string } {
  const colorterm = ctx.env.COLORTERM ?? "";
  if (/truecolor|24bit/i.test(colorterm)) return { depth: "truecolor", reason: `COLORTERM=${colorterm}` };
  const term = ctx.env.TERM ?? "";
  if (/256colou?r/i.test(term)) return { depth: "256", reason: `TERM=${term}` };
  return { depth: "16", reason: `TERM=${term || "unset"}` };
}

export function checkColorDepth(ctx: EnvContext): EnvCheck {
  const { depth, reason } = colorDepthGuess(ctx);
  if (depth === "truecolor" || depth === "256") {
    return { group: "terminal", level: "ok", code: "color-depth", message: `colour depth: ${depth} (${reason})` };
  }
  if (!ctx.isTTY) return { group: "terminal", level: "ok", code: "color-depth", message: `colour depth: ${depth} (${reason}; not a TTY)` };
  return {
    group: "terminal",
    level: "warn",
    code: "color-depth-low",
    message: `colour depth: ${depth} (${reason})`,
    fix: "use a 256-colour TERM (e.g. xterm-256color) or set COLORTERM=truecolor",
  };
}

export function checkTty(ctx: EnvContext): EnvCheck {
  if (ctx.isTTY) return { group: "terminal", level: "ok", code: "tty", message: "stdout is a TTY" };
  return { group: "terminal", level: "ok", code: "tty", message: "stdout is not a TTY (piped output)" };
}

export function checkConPty(ctx: EnvContext): EnvCheck {
  if (ctx.platform !== "win32") {
    return { group: "terminal", level: "ok", code: "conpty", message: `ConPTY: n/a (platform ${ctx.platform})` };
  }
  if (ctx.osRelease.trim().length === 0) {
    return {
      group: "terminal",
      level: "warn",
      code: "conpty-unknown",
      message: "Windows: OS build unknown, ConPTY support unverified",
      fix: "run on Windows 10 build 17763+ or Windows 11",
    };
  }
  return { group: "terminal", level: "ok", code: "conpty", message: `Windows build ${ctx.osRelease.trim()} (ConPTY)` };
}

const SYNC_KNOWN = new Set(["Windows Terminal", "WezTerm", "kitty", "ghostty", "iTerm2", "iTerm.app"]);

export function checkSyncSupport(ctx: EnvContext): EnvCheck {
  const name = termName(ctx);
  if (SYNC_KNOWN.has(name)) {
    return { group: "terminal", level: "ok", code: "sync-support", message: `synchronized output: supported (${name})` };
  }
  if (!ctx.isTTY) {
    return { group: "terminal", level: "ok", code: "sync-support", message: "synchronized output: skipped (not a TTY)" };
  }
  return {
    group: "terminal",
    level: "warn",
    code: "sync-unknown",
    message: `synchronized output support unknown for ${name || "this terminal"}`,
    fix: "prefer Windows Terminal, WezTerm, kitty, Ghostty or iTerm2 for flicker-free output",
  };
}

export async function checkUnicodeProbe(ctx: EnvContext, probe: boolean): Promise<EnvCheck> {
  if (!probe) {
    return { group: "terminal", level: "ok", code: "unicode-probe", message: "unicode probe: skipped (pass --probe on a TTY)" };
  }
  if (!ctx.isTTY) {
    return { group: "terminal", level: "ok", code: "unicode-probe", message: "unicode probe: skipped (not a TTY)" };
  }
  const result = await ctx.probeUnicode();
  if (result === "wide") {
    return { group: "terminal", level: "ok", code: "unicode-probe", message: "unicode probe: wide chars occupy 2 cells" };
  }
  if (result === "narrow") {
    return {
      group: "terminal",
      level: "warn",
      code: "unicode-narrow",
      message: "unicode probe: wide chars occupy 1 cell (CJK may misalign)",
      fix: "enable wide-character support in your terminal font settings",
    };
  }
  return {
    group: "terminal",
    level: "warn",
    code: "unicode-timeout",
    message: "unicode probe: no cursor report within 300 ms",
    fix: "run --probe on a real terminal; tmux/screen may swallow the report",
  };
}

export async function runTerminalChecks(ctx: EnvContext, probe: boolean): Promise<EnvCheck[]> {
  return [
    checkTerm(ctx),
    checkTerminalId(ctx),
    checkColorDepth(ctx),
    checkTty(ctx),
    checkConPty(ctx),
    checkSyncSupport(ctx),
    await checkUnicodeProbe(ctx, probe),
  ];
}

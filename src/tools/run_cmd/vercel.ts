import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ToolContext } from "../contracts.ts";
import { exeBaseOf, writesOutput, type StageClass } from "./table.ts";

export type VercelExe = "agent-browser" | "agent-desktop";

const READONLY: StageClass = { effectClass: "process_spawn", readOnly: true, runsProjectCode: false };
const DEFAULT: StageClass = { effectClass: "process_spawn", readOnly: false, runsProjectCode: false };
const GUI_ACTION: StageClass = { effectClass: "gui_action", readOnly: false, runsProjectCode: false };
const NETWORK: StageClass = { effectClass: "network_call", readOnly: false, runsProjectCode: false };
const OPAQUE: StageClass = { effectClass: "opaque", readOnly: false, runsProjectCode: false };

const VALUED_GLOBAL_FLAGS = new Set([
  "--session",
  "--namespace",
  "--profile",
  "--state",
  "--engine",
  "--agent-id",
  "--trace",
  "--screenshot",
  "--config",
  "--proxy",
  "--allowed-domains",
  "--action-policy",
  "--screenshot-dir",
  "--download-path",
  "--wait-timeout",
  "--cdp",
]);

const ISOLATION_FLAGS = new Set([
  "--session",
  "--namespace",
  "--profile",
  "--state",
  "--restore",
  "--cdp",
  "--auto-connect",
  "--config",
  "--proxy",
  "--proxy-bypass",
  "--allowed-domains",
  "--action-policy",
  "--ignore-https-errors",
  "--ca-cert",
  "--agent-id",
]);

const BROWSER_OBSERVE = new Set([
  "snapshot",
  "get",
  "is",
  "read",
  "console",
  "errors",
  "network",
  "a11y",
  "inspect",
  "vitals",
  "wait",
  "screenshot",
  "diff",
  "skills",
  "status",
  "doctor",
]);

const BROWSER_GUI = new Set([
  "back",
  "forward",
  "reload",
  "pushstate",
  "tab",
  "frame",
  "click",
  "dblclick",
  "fill",
  "type",
  "press",
  "keyboard",
  "hover",
  "focus",
  "select",
  "check",
  "uncheck",
  "scroll",
  "drag",
  "mouse",
  "find",
  "dialog",
  "highlight",
  "close",
  "cookies",
  "storage",
  "set",
  "clipboard",
  "confirm",
  "deny",
]);

const BROWSER_FILE_WRITE = new Set(["download", "pdf", "record", "trace", "profiler"]);

const BROWSER_OPAQUE = new Set([
  "eval",
  "upload",
  "auth",
  "connect",
  "mcp",
  "webmcp",
  "flow",
  "chat",
  "batch",
  "plugin",
  "install",
  "upgrade",
  "profiles",
  "state",
  "session",
  "stream",
  "dashboard",
  "react",
]);

const DESKTOP_OBSERVE = new Set([
  "snapshot",
  "find",
  "get",
  "is",
  "screenshot",
  "list-surfaces",
  "list-apps",
  "list-windows",
  "list-displays",
  "list-notifications",
  "wait",
  "status",
  "version",
  "skills",
  "permissions",
]);

const DESKTOP_GUI = new Set([
  "click",
  "double-click",
  "triple-click",
  "right-click",
  "type",
  "set-value",
  "clear",
  "focus",
  "select",
  "toggle",
  "check",
  "uncheck",
  "expand",
  "collapse",
  "scroll",
  "scroll-to",
  "press",
  "hover",
  "drag",
  "mouse-move",
  "mouse-click",
  "mouse-wheel",
  "key-down",
  "key-up",
  "mouse-down",
  "mouse-up",
  "focus-window",
  "resize-window",
  "move-window",
  "minimize",
  "maximize",
  "restore",
  "close-app",
  "open-system-surface",
  "dismiss-notification",
  "dismiss-all-notifications",
  "notification-action",
  "clipboard-set",
  "clipboard-clear",
  "clipboard-get",
]);

const DESKTOP_OPAQUE = new Set(["session", "trace", "cursor-overlay", "sandbox", "batch", "mcp"]);

interface ParsedVercelArgs {
  sub: string | undefined;
  afterSub: string[];
  hasVersionOrHelp: boolean;
  hasHeaded: boolean;
  hasIsolationFlag: boolean;
  hasDesktopWriteFlag: boolean;
  desktopFlagPaths: string[];
  vercelDirPaths: string[];
}

function parseVercelArgs(exe: string, rest: readonly string[]): ParsedVercelArgs {
  let sub: string | undefined;
  const afterSub: string[] = [];
  let hasVersionOrHelp = false;
  let hasHeaded = false;
  let hasIsolationFlag = false;
  let hasDesktopWriteFlag = false;
  const desktopFlagPaths: string[] = [];
  const vercelDirPaths: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("-")) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(0, eq) : a;
      const inlineVal = eq > 0 ? a.slice(eq + 1) : undefined;
      if (ISOLATION_FLAGS.has(name)) hasIsolationFlag = true;
      if (name === "--headed") hasHeaded = true;
      if (name === "--version" || name === "--help" || (rest.length === 1 && name === "-v")) {
        hasVersionOrHelp = true;
      }
      if (VALUED_GLOBAL_FLAGS.has(name)) {
        const val = inlineVal !== undefined ? inlineVal : rest[i + 1];
        if (inlineVal === undefined) i++;
        if (exe === "agent-desktop" && (name === "--trace" || name === "--screenshot")) {
          hasDesktopWriteFlag = true;
          if (val !== undefined && val.length > 0) desktopFlagPaths.push(val);
        }
        if (exe === "agent-browser" && (name === "--screenshot-dir" || name === "--download-path")) {
          if (val !== undefined && val.length > 0) vercelDirPaths.push(val);
        }
      }
      continue;
    }
    if (sub === undefined) sub = a;
    else afterSub.push(a);
  }

  return {
    sub,
    afterSub,
    hasVersionOrHelp,
    hasHeaded,
    hasIsolationFlag,
    hasDesktopWriteFlag,
    desktopFlagPaths,
    vercelDirPaths,
  };
}

export function isVercelExe(exe: string): exe is VercelExe {
  return exe === "agent-browser" || exe === "agent-desktop";
}

function classifyBrowser(p: ParsedVercelArgs): StageClass {
  if (p.sub === undefined) return p.hasVersionOrHelp ? READONLY : OPAQUE;
  if (BROWSER_OPAQUE.has(p.sub)) return OPAQUE;
  if (p.sub === "open") return NETWORK;
  if (p.sub === "tab") return p.afterSub[0] === "new" && p.afterSub.length >= 2 ? NETWORK : GUI_ACTION;
  if (BROWSER_GUI.has(p.sub)) return GUI_ACTION;
  if (BROWSER_FILE_WRITE.has(p.sub)) return DEFAULT;
  if (p.sub === "screenshot") return p.afterSub.length > 0 ? DEFAULT : READONLY;
  if (BROWSER_OBSERVE.has(p.sub)) return READONLY;
  return OPAQUE;
}

function classifyDesktop(p: ParsedVercelArgs): StageClass {
  if (p.sub === undefined) return p.hasVersionOrHelp ? READONLY : OPAQUE;
  if (DESKTOP_OPAQUE.has(p.sub)) return OPAQUE;
  if (DESKTOP_GUI.has(p.sub)) return GUI_ACTION;
  if (p.sub === "launch") return DEFAULT;
  if (p.sub === "screenshot") return p.afterSub.length > 0 ? DEFAULT : READONLY;
  if (DESKTOP_OBSERVE.has(p.sub)) return p.hasDesktopWriteFlag ? DEFAULT : READONLY;
  return OPAQUE;
}

export function classifyVercelStage(exe: string, rest: readonly string[]): StageClass {
  if (!isVercelExe(exe)) return OPAQUE;
  const p = parseVercelArgs(exe, rest);
  if (p.hasIsolationFlag) return OPAQUE;
  let result = exe === "agent-browser" ? classifyBrowser(p) : classifyDesktop(p);
  if (result === OPAQUE) return OPAQUE;
  if (result === READONLY && rest.some((a) => writesOutput(exe, a))) result = DEFAULT;
  if (p.hasHeaded && (result === READONLY || result === DEFAULT)) return GUI_ACTION;
  return result;
}

export function vercelGrantKey(exe: string, rest: readonly string[]): string {
  const p = parseVercelArgs(exe, rest);
  const base = p.sub !== undefined ? `run_cmd:${exe} ${p.sub}` : `run_cmd:${exe}`;
  return p.hasHeaded ? `${base} --headed` : base;
}

export function vercelOutsideWritePaths(exe: string, rest: readonly string[]): string[] {
  if (!isVercelExe(exe)) return [];
  const p = parseVercelArgs(exe, rest);
  const out = [...p.desktopFlagPaths, ...p.vercelDirPaths];
  const hasPositionalWrite =
    exe === "agent-browser"
      ? p.sub !== undefined && (BROWSER_FILE_WRITE.has(p.sub) || p.sub === "screenshot")
      : p.sub === "screenshot";
  if (hasPositionalWrite) {
    for (const arg of p.afterSub) {
      if (!/^https?:\/\//i.test(arg)) out.push(arg);
    }
  }
  return out;
}

export function vercelEnv(
  argvStages: readonly (readonly string[])[],
  ctx: Pick<ToolContext, "stateDir" | "runId">,
): Record<string, string> {
  if (!ctx.stateDir || !ctx.runId) return {};
  if (!argvStages.some((argv) => isVercelExe(exeBaseOf(argv[0] ?? "")))) return {};
  const session = `run-${ctx.runId.replace(/[^A-Za-z0-9_-]/g, "-")}`;
  const vercelRoot = join(resolve(ctx.stateDir), "vercel");
  const desktopHome = join(vercelRoot, "desktop");
  const socketDir = join(vercelRoot, "browser");
  const screenshotDir = join(vercelRoot, "screenshots");
  const downloadPath = join(vercelRoot, "downloads");
  for (const dir of [desktopHome, socketDir, screenshotDir, downloadPath]) {
    mkdirSync(dir, { recursive: true });
  }
  return {
    AGENT_DESKTOP_HOME: desktopHome,
    AGENT_DESKTOP_SESSION: session,
    AGENT_BROWSER_SESSION: session,
    AGENT_BROWSER_SOCKET_DIR: socketDir,
    AGENT_BROWSER_SCREENSHOT_DIR: screenshotDir,
    AGENT_BROWSER_DOWNLOAD_PATH: downloadPath,
  };
}

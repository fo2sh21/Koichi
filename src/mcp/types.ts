import type { OutsideItem } from "../outside/item.ts";
import type { ToolDef } from "../tools/contracts.ts";

export const MCP_SEARCH_TOOL = "mcp_search";
export const MCP_CALL_TOOL = "mcp_call";
export const MCP_NAME_SEPARATOR = "__";

export interface McpServerEntry {
  item: OutsideItem;
  /** Only from the user's own config file. Never part of the approved hash. */
  purpose?: string;
}

export interface McpConfig {
  servers: McpServerEntry[];
  /** Real tool names, `<server>__<tool>`. Only from the user's own config file. */
  showInFull: string[];
  errors: string[];
}

export interface McpToolHints {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Exactly what the server sent. Everything in it is untrusted text. */
export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  hints?: McpToolHints;
}

export interface McpResourceInfo {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  /** True when `uri` is a template such as `file:///{path}`. */
  template?: boolean;
}

export type McpProtocol = "2026-07-28" | "legacy";

export interface McpListing {
  protocol: McpProtocol;
  /** The server's own instructions. Untrusted text. */
  guide?: string;
  tools: McpToolDefinition[];
  resources: McpResourceInfo[];
}

export type McpToolStatus = "on" | "unchecked" | "off";

export interface McpToolState {
  definition: McpToolDefinition;
  defHash: string;
  status: McpToolStatus;
  /** Plain words, shown to the person. */
  reason?: string;
  /** The last definition that was on, when this one replaced it. */
  previous?: McpToolDefinition;
  /** True once a model read this exact definition and found nothing. */
  textChecked: boolean;
}

export interface McpRemembered {
  server: string;
  itemHash: string;
  protocol: McpProtocol;
  guide?: string;
  tools: McpToolState[];
  resources: McpResourceInfo[];
  at: string;
}

export interface McpDefinitionStore {
  get(server: string, itemHash: string): McpRemembered | undefined;
  /** The first listing for an item hash is the baseline: every tool is on. Later additions and changes are unchecked. */
  remember(server: string, itemHash: string, listing: McpListing): McpRemembered;
  /** Does nothing and returns false when the tool no longer has `defHash`. */
  setStatus(server: string, itemHash: string, tool: string, defHash: string, status: McpToolStatus, reason?: string): boolean;
  markTextChecked(server: string, itemHash: string, tool: string, defHash: string): boolean;
  forget(server: string): void;
}

export interface McpCallResult {
  /** Text, with pictures, audio and links described in words. Untrusted. */
  text: string;
  isError: boolean;
}

/** The link broke while a call was open: the call may or may not have happened, and must never be repeated. */
export class McpConnectionLost extends Error {}

/** The server refused, answered nonsense, asked for input, or ran out of time before the call was sent. */
export class McpServerError extends Error {}

/** The server answered after the call was sent, but whether the call ran is unknown. */
export class McpCallUnconfirmed extends McpServerError {
  constructor(message: string) {
    super(message);
    this.name = "McpCallUnconfirmed";
  }
}

export interface McpClient {
  readonly protocol: McpProtocol;
  list(signal?: AbortSignal): Promise<McpListing>;
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult>;
  readResource(uri: string, signal?: AbortSignal): Promise<McpCallResult>;
  readonly closed: boolean;
  close(): Promise<void>;
}

/** Marks a ToolDef as a tool of a server. The gateway judges by this, never by the tool's name or hints. */
export interface McpToolMark {
  server: string;
  tool: string;
  defHash: string;
}

export type McpRewrite =
  | { ok: true; tool: string; args: Record<string, unknown> }
  | { ok: false; message: string };

export type McpCheckVerdict = "clean" | "suspicious" | "new_powers" | "unanswered";

export interface McpCheckRequest {
  server: string;
  tools: McpToolState[];
  accepted?: McpToolDefinition[];
}

export type McpCheckFn = (req: McpCheckRequest, signal?: AbortSignal) => Promise<ReadonlyMap<string, { verdict: McpCheckVerdict; why: string }>>;

export interface McpCallContext {
  sessionId: string;
  projectRoot: string;
  /** False in plan mode: nothing may start. */
  mayStart: boolean;
  /** Smart and auto: a changed tool that the check finds clean goes back on by itself. In build only a person turns it on. */
  acceptClean: boolean;
  signal?: AbortSignal;
  /** Absent means no model may be asked: unattended runs, plan mode. */
  check?: McpCheckFn;
}

export interface McpSet {
  /** Approved servers and the user's own ones. A project's unapproved server is left out: its name is not the user's yet. */
  promptServers(): { name: string; purpose?: string }[];
  /** Real tools by final name, from remembered definitions. Never starts anything. */
  lookup(tool: string): ToolDef | undefined;
  /** Real tools the user marked as shown in full, within the token limit. */
  shownInFull(): ToolDef[];
  /** Bridge call to real name and corrected arguments. Never starts anything. */
  rewrite(args: unknown): McpRewrite;
  search(args: { query?: string; server?: string }, ctx: McpCallContext): Promise<string>;
  /** The state behind a real tool name, for cards and the reviewer. */
  toolState(tool: string): { server: string; state: McpToolState } | undefined;
  /** Turns a changed tool back on. It still asks. */
  accept(tool: string, defHash: string): boolean;
  /** The item a call would start, when it still needs a yes. Undefined when nothing needs asking. */
  itemNeedingApproval(tool: string, args: unknown, sessionId?: string): OutsideItem | undefined;
  items(): OutsideItem[];
  resetShownGuides?(sessionId: string): void;
  mcpAllowed?(tool: string, defHash: string): boolean;
  stopSession(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

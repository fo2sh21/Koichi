export interface UserRow {
  kind: "user";
  key: string;
  turnId: string;
  text: string;
  pending?: boolean;
}

export interface AssistantRow {
  kind: "assistant";
  key: string;
  itemId: string;
  turnId: string;
  text: string;
  live: boolean;
}

export interface ReasoningRow {
  kind: "reasoning";
  key: string;
  itemId: string;
  turnId: string;
  text: string;
  live: boolean;
}

export interface ToolEditInfo {
  path: string;
  added: number;
  removed: number;
}

export interface ToolReview {
  verdict: "allow" | "refuse" | "ask";
  reason: string;
}

export interface ToolRow {
  kind: "tool";
  key: string;
  itemId: string;
  turnId: string;
  tool: string;
  title: string;
  status?: string;
  summary?: string;
  output?: string;
  liveOutput?: string;
  exitCode?: number;
  edit?: ToolEditInfo;
  review?: ToolReview;
  deniedReason?: string;
}

export interface VerifierRow {
  kind: "verifier";
  key: string;
  turnId: string;
  passed: boolean;
  detail: string;
}

export interface CompactionRow {
  kind: "compaction";
  key: string;
  turnId: string;
  before: number;
  after: number;
}

export interface CommandOutputRow {
  kind: "command-output";
  key: string;
  name: string;
  text: string;
  turnId?: string;
}

export interface ErrorRow {
  kind: "error";
  key: string;
  message: string;
}

export interface NoteRow {
  kind: "note";
  key: string;
  text: string;
  turnId?: string;
}

export interface SteerRow {
  kind: "steer";
  key: string;
  text: string;
}

export type Row =
  | UserRow
  | AssistantRow
  | ReasoningRow
  | ToolRow
  | VerifierRow
  | CompactionRow
  | CommandOutputRow
  | ErrorRow
  | NoteRow
  | SteerRow;

export interface OpenAsk {
  askId: string;
  turnId: string;
  kind: string;
  tool?: string;
  title: string;
  argHash?: string;
  diffPreview?: string;
  choices?: string[];
  grantable?: boolean;
  sessionAllowable?: boolean;
  alwaysAllowable?: boolean;
  reviewReason?: string;
}

export type TurnState = "idle" | "starting" | "running" | "waiting";

export type Snapshot = TuiSnapshot;

export interface TuiSnapshot {
  rows: Row[];
  asks: OpenAsk[];
  /** Grows when the held list may have changed. 0 while the session has held nothing. */
  heldRev: number;
  turnState: TurnState;
  runningTurnId?: string;
  mode?: string;
  model?: string;
  effort?: string;
  title?: string;
  projectRoot?: string;
  costUsd?: number;
}

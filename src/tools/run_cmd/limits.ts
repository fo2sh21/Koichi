export const DEFAULT_TIMEOUT_SECONDS = 600;
export const DEFAULT_STALL_SECONDS = 120;
export const MAX_LIMIT_SECONDS = 3600;

const longer = (field: string, seconds: number): string =>
  seconds < MAX_LIMIT_SECONDS ? `raise ${field} (up to ${MAX_LIMIT_SECONDS}) or start it with background: "run"` : 'start it with background: "run"';

export function timeoutNote(seconds: number): string {
  return `[stopped: still running after ${seconds}s. If it needs longer, ${longer("timeoutSeconds", seconds)}]`;
}

export function stallNote(seconds: number): string {
  return `[stopped: no output for ${seconds}s. If it is quiet by nature, ${longer("stallSeconds", seconds)}; if it was waiting for input, pass that input as arguments]`;
}

export function withNote(output: string, note: string): string {
  return output.length === 0 || output.endsWith("\n") ? output + note : `${output}\n${note}`;
}

import type { TodoItem } from "../../tools/todo.ts";
import type { RunContext } from "./run-context.ts";

export function applyTodoResult(rc: RunContext, toolName: string, args: unknown): void {
  if (toolName !== "todo") return;
  const items = (args as { items?: unknown }).items;
  if (!Array.isArray(items)) return;
  rc.todo = (items as TodoItem[]).map((item) => ({ content: item.content, status: item.status }));
}

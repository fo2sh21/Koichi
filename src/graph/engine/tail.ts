import type { TodoItem } from "../../tools/todo.ts";

export function renderTail(rc: { todo?: readonly TodoItem[] }): string | undefined {
  const items = rc.todo;
  if (!items || items.length === 0) return undefined;
  const lines = items.map((item) => {
    const marker = item.status === "done" ? "[x]" : item.status === "in_progress" ? "[>]" : "[ ]";
    return `${marker} ${item.content}`;
  });
  return `Todo:\n${lines.join("\n")}`;
}

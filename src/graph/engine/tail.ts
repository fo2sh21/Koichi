import { scrubStringWithFlag } from "../../core/scrub.ts";
import type { TodoItem } from "../../tools/todo.ts";

export function renderTail(rc: { todo?: readonly TodoItem[] }, extra?: string): string | undefined {
  const items = rc.todo;
  const todo = !items || items.length === 0
    ? undefined
    : `Todo:\n${items
        .map((item) => {
          const marker = item.status === "done" ? "[x]" : item.status === "in_progress" ? "[>]" : "[ ]";
          return `${marker} ${scrubStringWithFlag(item.content).out}`;
        })
        .join("\n")}`;
  const tail = [todo, extra].filter((s): s is string => typeof s === "string" && s !== "");
  return tail.length > 0 ? tail.join("\n") : undefined;
}

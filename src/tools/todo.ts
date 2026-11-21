import { z } from "zod";
import { deriveValidate, type ToolDef } from "./contracts.ts";

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "done";
}

export const todoItemSchema = z.strictObject({
  content: z.string().min(1).max(300),
  status: z.enum(["pending", "in_progress", "done"]),
});

export const todoInputSchema = z.strictObject({
  items: z.array(todoItemSchema).max(50),
});

export interface TodoCounts {
  pending: number;
  in_progress: number;
  done: number;
}

export function countTodo(items: readonly TodoItem[]): TodoCounts {
  let pending = 0;
  let in_progress = 0;
  let done = 0;
  for (const item of items) {
    if (item.status === "done") done++;
    else if (item.status === "in_progress") in_progress++;
    else pending++;
  }
  return { pending, in_progress, done };
}

export const todoTool: ToolDef = {
  name: "todo",
  version: "1.0.0",
  description: "Replace the run todo list; at most one item may be in_progress.",
  inputSchema: todoInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  concurrency: "serial",
  validate: deriveValidate(todoInputSchema, (args) => {
    const items = (args as { items?: unknown }).items;
    if (!Array.isArray(items)) return null;
    let active = 0;
    for (const item of items) {
      if (typeof item === "object" && item !== null && (item as { status?: unknown }).status === "in_progress") active++;
    }
    return active > 1 ? "at most one in_progress item" : null;
  }),
  run: (args) => {
    const items = (args as { items: TodoItem[] }).items;
    return { ok: true, counts: countTodo(items) };
  },
};

import { describe, expect, test } from "bun:test";
import { checkAppendOnly } from "../src/context/append-only.ts";

const system = { role: "system", content: "s" };
const user = (t: string) => ({ role: "user", content: t });
const assistant = (t: string) => ({ role: "assistant", content: t });
const base = (messages: unknown[]) => ({ model: "m", stream: false, tools: [{ name: "read_file" }], messages });

describe("checkAppendOnly", () => {
  test("equal bodies pass", () => {
    expect(checkAppendOnly(base([system, user("hi")]), base([system, user("hi")]))).toEqual({ ok: true });
  });

  test("a grown tail passes and other body fields are ignored", () => {
    const prev = base([system, user("hi")]);
    const next = { model: "other", stream: true, stream_options: { include_usage: true }, tools: [{ name: "read_file" }], messages: [system, user("hi"), assistant("yo")] };
    expect(checkAppendOnly(prev, next)).toEqual({ ok: true });
  });

  test("a changed system message fails", () => {
    const prev = base([system, user("hi")]);
    const next = base([{ role: "system", content: "other" }, user("hi")]);
    expect(checkAppendOnly(prev, next)).toEqual({ ok: false, reason: "system" });
  });

  test("changed tools fail", () => {
    const prev = base([system, user("hi")]);
    const next = { model: "m", tools: [{ name: "write_file" }], messages: [system, user("hi")] };
    expect(checkAppendOnly(prev, next)).toEqual({ ok: false, reason: "tools" });
  });

  test("a changed message at index 2 reports its index", () => {
    const prev = base([system, user("hi"), assistant("a")]);
    const next = base([system, user("hi"), assistant("b")]);
    expect(checkAppendOnly(prev, next)).toEqual({ ok: false, reason: "message", index: 2 });
  });

  test("a shorter next fails at the first missing index", () => {
    const prev = base([system, user("hi"), assistant("a")]);
    const next = base([system, user("hi")]);
    expect(checkAppendOnly(prev, next)).toEqual({ ok: false, reason: "message", index: 2 });
  });

  test("top-level system bodies check system, tools, and messages from index 0", () => {
    const sys = [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }];
    const tools = [{ name: "read_file", description: "r", input_schema: { type: "object" } }];
    const u0 = { role: "user", content: [{ type: "text", text: "hi" }] };
    const a1 = { role: "assistant", content: [{ type: "text", text: "yo" }] };
    const topBase = (messages: unknown[], s: unknown = sys, t: unknown = tools) => ({
      model: "m",
      max_tokens: 64000,
      system: s,
      tools: t,
      messages,
      cache_control: { type: "ephemeral" },
    });

    expect(checkAppendOnly(topBase([u0]), topBase([u0, a1]))).toEqual({ ok: true });
    expect(checkAppendOnly(topBase([u0]), topBase([u0], [{ type: "text", text: "changed" }]))).toEqual({ ok: false, reason: "system" });
    expect(checkAppendOnly(topBase([u0]), topBase([u0], sys, [{ name: "write_file" }]))).toEqual({ ok: false, reason: "tools" });
    expect(checkAppendOnly(topBase([u0]), topBase([{ role: "user", content: [{ type: "text", text: "edited" }] }]))).toEqual({
      ok: false,
      reason: "message",
      index: 0,
    });
    expect(checkAppendOnly(topBase([u0, a1]), topBase([u0]))).toEqual({ ok: false, reason: "message", index: 1 });
  });
});

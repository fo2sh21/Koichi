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
});

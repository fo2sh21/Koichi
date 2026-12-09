import { describe, expect, test } from "bun:test";
import { UserStore } from "../src/auth/users.ts";

describe("UserStore", () => {
  test("verifies the right password only", () => {
    const users = new UserStore();
    users.create("Ada@Example.test", "correct horse");
    expect(users.verifyPassword("ada@example.test", "correct horse")).toBeDefined();
    expect(users.verifyPassword("ada@example.test", "wrong")).toBeUndefined();
  });

  test("setPassword replaces the hash and notifies listeners", () => {
    const users = new UserStore();
    const u = users.create("bob@example.test", "old");
    const seen: string[] = [];
    users.onPasswordChanged((id) => seen.push(id));
    users.setPassword(u.id, "new");
    expect(users.verifyPassword("bob@example.test", "old")).toBeUndefined();
    expect(users.verifyPassword("bob@example.test", "new")).toBeDefined();
    expect(seen).toEqual([u.id]);
  });

  test("rejects duplicate emails", () => {
    const users = new UserStore();
    users.create("c@example.test", "x");
    expect(() => users.create("C@example.test", "y")).toThrow();
  });
});

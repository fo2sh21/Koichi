import { describe, expect, test } from "bun:test";
import { scripted } from "./scripted-provider.ts";
import { data, errorText, setupServe } from "./mcp-serve-harness.ts";

const final = { finalAnswer: "done", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 };

describe("mcp-serve settings", () => {
  test("one closed list of settings actions maps to daemon methods", async () => {
    const h = await setupServe(() => scripted([final]));
    try {
      const listed = await h.value().client.listTools();
      const settingsTool = listed.tools.find((t) => t.name === "settings")!;
      const inputSchema = settingsTool.inputSchema as { properties?: { action?: { enum?: string[] } } };
      const actions = inputSchema.properties?.action?.enum ?? [];
      expect(actions).toEqual([
        "folders.add",
        "outside.list",
        "outside.approve",
        "outside.remove",
        "sessions.setMode",
        "sessions.setModel",
        "models.list",
        "skills.list",
        "skills.set",
        "skills.accept",
        "skills.pick",
        "permissions.revoke",
        "ledger.list",
        "ledger.remove",
        "ledger.confirm",
      ]);
      expect(actions.some((a) => a.startsWith("clients."))).toBe(false);

      const started = data(await h.value().call("start_run", { prompt: "hi", projectRoot: h.root }));
      const sessionId = started.sessionId as string;

      const models = data(await h.value().call("settings", { action: "models.list" }));
      expect(models.action).toBe("models.list");
      expect(Array.isArray((models.result as any).providers)).toBe(true);

      const outside = data(await h.value().call("settings", { action: "outside.list", projectRoot: h.root }));
      expect(outside.action).toBe("outside.list");
      expect(Array.isArray((outside.result as any).items)).toBe(true);
      expect(Array.isArray((outside.result as any).approvals)).toBe(true);
      expect(Array.isArray((outside.result as any).errors)).toBe(true);

      const skills = data(await h.value().call("settings", { action: "skills.list", projectRoot: h.root }));
      expect(Array.isArray((skills.result as any).skills)).toBe(true);

      const mode = data(await h.value().call("settings", { action: "sessions.setMode", sessionId, mode: "plan" }));
      expect(mode.result).toMatchObject({ sessionId, mode: "plan" });

      const ledger = data(await h.value().call("settings", { action: "ledger.list", sessionId }));
      expect(Array.isArray((ledger.result as any).entries)).toBe(true);

      const folder = data(await h.value().call("settings", { action: "folders.add", sessionId, path: h.base }));
      expect(folder.action).toBe("folders.add");
      expect((folder.result as any).folders).toHaveLength(1);

      expect(await errorText(h.value().call("settings", { action: "folders.add", sessionId }))).toContain("needs path");
      expect(await errorText(h.value().call("settings", { action: "skills.set", projectRoot: h.root, name: "x", layer: "user" }))).toContain(
        "needs use or pinned",
      );
    } finally {
      await h.cleanup();
    }
  });
});

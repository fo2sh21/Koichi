import { describe, test, expect } from "bun:test";
import { parseOpenCodeGoWireResponse } from "../src/runtime/opencode-go.ts";

const P = { inPer1M: 0.25, outPer1M: 1.0 };
const wire = (message: object, finish_reason?: string) =>
  JSON.stringify({ choices: [{ message: { role: "assistant", ...message }, finish_reason }] });
const call = (name: string | undefined, args: unknown) => ({
  id: "c",
  type: "function",
  function: { ...(name ? { name } : {}), arguments: args },
});

describe("opencode-go adapter fixes", () => {
  test("multiple malformed tool calls: all errors joined, valid sibling kept", () => {
    const r = parseOpenCodeGoWireResponse(
      wire({
        tool_calls: [
          call("a", "{bad"),
          call("read_file", '{"path":"x"}'),
          call("b", "[1]"),
          call(undefined, "{}"),
        ],
      }),
      "p",
      P,
    );
    expect(r.proposals).toEqual([{ tool: "read_file", args: { path: "x" } }]);
    expect(r.rawError).toContain("malformed_tool_args for a:");
    expect(r.rawError).toContain("malformed_tool_args for b: arguments must be a JSON object");
    expect(r.rawError).toContain("malformed_tool_call: missing function.name");
    expect(r.rawError!.split("; ").length).toBe(3);
  });

  test("single error string is unchanged", () => {
    const r = parseOpenCodeGoWireResponse(wire({ tool_calls: [call("b", "[1]")] }), "p", P);
    expect(r.rawError).toBe("malformed_tool_args for b: arguments must be a JSON object");
  });

  test("finish_reason length with no proposals is flagged truncated", () => {
    const r = parseOpenCodeGoWireResponse(
      wire({ content: "", reasoning_content: "thinking..." }, "length"),
      "p",
      P,
    );
    expect(r.rawError).toBe("truncated: finish_reason=length");
  });

  test("finish_reason length with valid proposal is not flagged", () => {
    const r = parseOpenCodeGoWireResponse(
      wire({ tool_calls: [call("read_file", '{"path":"x"}')] }, "length"),
      "p",
      P,
    );
    expect(r.rawError).toBeUndefined();
    expect(r.proposals?.length).toBe(1);
  });

  test("finish_reason length with a non-empty answer is not flagged (no paid retry loop; M1)", () => {
    const r = parseOpenCodeGoWireResponse(wire({ content: "a long answer that got cut" }, "length"), "p", P);
    expect(r.rawError).toBeUndefined();
  });
});

import type { ToolDef } from "./contracts.ts";

export const MAX_ADDED_DESCRIPTION = 4000;
// The strictest name rule among the model providers Koichi speaks to.
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Marks a tool that is not built in. Such a tool states its own risk; nothing about it is assumed. */
export function defineTool(def: ToolDef): ToolDef {
  const fail = (why: string): never => {
    throw new Error(`tool ${def.name}: ${why}`);
  };
  if (!TOOL_NAME.test(def.name)) fail("the name may hold only letters, digits, _ and -, at most 64");
  if (def.classify ? !def.classifyRange?.length : !def.effectClass) fail("needs an effectClass, or classify with a classifyRange");
  if (!def.reversibility) fail("needs a reversibility");
  if (def.description.length === 0 || def.description.length > MAX_ADDED_DESCRIPTION) fail(`description must be 1..${MAX_ADDED_DESCRIPTION} chars`);
  return Object.freeze({ ...def, added: true as const });
}

/** Case is ignored: a model that sees both `gh` and `GH` cannot tell which one it is allowed to use. */
export function assertNoNameClash(builtIn: Iterable<string>, added: readonly ToolDef[]): void {
  const taken = new Map([...builtIn].map((name) => [name.toLowerCase(), `the built-in tool ${name}`]));
  for (const def of added) {
    if (!def.added) throw new Error(`tool ${def.name}: tools added at start must be made with defineTool`);
    const owner = taken.get(def.name.toLowerCase());
    if (owner) throw new Error(`tool ${def.name}: the name is already used by ${owner}`);
    taken.set(def.name.toLowerCase(), `the added tool ${def.name}`);
  }
}

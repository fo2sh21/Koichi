import { readFileTool, type ToolDef } from "./read_file.ts";
import { writeFileTool } from "./write_file.ts";

export const tools: Record<string, ToolDef> = Object.freeze({
  read_file: readFileTool,
  write_file: writeFileTool,
});

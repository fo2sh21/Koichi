import { readFileSync } from "node:fs";
import coreWasmPath from "web-tree-sitter/tree-sitter.wasm" with { type: "file" };
import bashWasm from "tree-sitter-wasms/out/tree-sitter-bash.wasm" with { type: "file" };
import cssWasm from "tree-sitter-wasms/out/tree-sitter-css.wasm" with { type: "file" };
import goWasm from "tree-sitter-wasms/out/tree-sitter-go.wasm" with { type: "file" };
import htmlWasm from "tree-sitter-wasms/out/tree-sitter-html.wasm" with { type: "file" };
import javascriptWasm from "tree-sitter-wasms/out/tree-sitter-javascript.wasm" with { type: "file" };
import jsonWasm from "tree-sitter-wasms/out/tree-sitter-json.wasm" with { type: "file" };
import pythonWasm from "tree-sitter-wasms/out/tree-sitter-python.wasm" with { type: "file" };
import rustWasm from "tree-sitter-wasms/out/tree-sitter-rust.wasm" with { type: "file" };
import tomlWasm from "tree-sitter-wasms/out/tree-sitter-toml.wasm" with { type: "file" };
import tsxWasm from "tree-sitter-wasms/out/tree-sitter-tsx.wasm" with { type: "file" };
import typescriptWasm from "tree-sitter-wasms/out/tree-sitter-typescript.wasm" with { type: "file" };
import yamlWasm from "tree-sitter-wasms/out/tree-sitter-yaml.wasm" with { type: "file" };

export const EMBEDDED_CORE_WASM: Uint8Array = readFileSync(coreWasmPath);

export const EMBEDDED_GRAMMARS: Record<string, Uint8Array> = {
  "tree-sitter-bash.wasm": readFileSync(bashWasm),
  "tree-sitter-css.wasm": readFileSync(cssWasm),
  "tree-sitter-go.wasm": readFileSync(goWasm),
  "tree-sitter-html.wasm": readFileSync(htmlWasm),
  "tree-sitter-javascript.wasm": readFileSync(javascriptWasm),
  "tree-sitter-json.wasm": readFileSync(jsonWasm),
  "tree-sitter-python.wasm": readFileSync(pythonWasm),
  "tree-sitter-rust.wasm": readFileSync(rustWasm),
  "tree-sitter-toml.wasm": readFileSync(tomlWasm),
  "tree-sitter-tsx.wasm": readFileSync(tsxWasm),
  "tree-sitter-typescript.wasm": readFileSync(typescriptWasm),
  "tree-sitter-yaml.wasm": readFileSync(yamlWasm),
};

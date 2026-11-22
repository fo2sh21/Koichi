import Parser from "web-tree-sitter";
import { loadLanguage } from "./ast-gate.ts";
import {
  boundedLevenshtein, leadingIndent, normalizeStage3Needle, normFuzzyLine,
  reindentNewLines, scoreStage4Window, splitNeedleAndNew, type CascadeEditPlan,
} from "./edit-cascade.ts";

export interface Stage2Helpers {
  normalizeWithMap: (text: string) => { norm: string; map: number[] };
  spanEnd: (map: number[], text: string, normEnd: number) => number;
}

type AstFamily = "ts" | "py" | "go" | "rs" | "sh";

const FAMILY_BY_WASM: Readonly<Record<string, AstFamily>> = {
  "tree-sitter-typescript.wasm": "ts", "tree-sitter-tsx.wasm": "ts", "tree-sitter-javascript.wasm": "ts",
  "tree-sitter-python.wasm": "py", "tree-sitter-go.wasm": "go", "tree-sitter-rust.wasm": "rs", "tree-sitter-bash.wasm": "sh",
};

const DECL_TYPES: Readonly<Record<AstFamily, ReadonlySet<string>>> = {
  ts: new Set([
    "function_declaration", "generator_function_declaration", "function_signature",
    "method_definition", "method_signature", "abstract_method_signature",
    "class_declaration", "abstract_class_declaration", "interface_declaration",
    "type_alias_declaration", "enum_declaration", "internal_module",
  ]),
  py: new Set(["function_definition", "class_definition"]),
  go: new Set(["function_declaration", "method_declaration", "type_declaration"]),
  rs: new Set(["function_item", "function_signature_item", "struct_item", "enum_item", "trait_item", "type_item", "mod_item", "impl_item"]),
  sh: new Set(["function_definition"]),
};

const COMMENT_OR_DECORATOR: Readonly<Record<AstFamily, ReadonlySet<string>>> = {
  ts: new Set(["comment", "decorator"]), py: new Set(["comment", "decorator"]),
  go: new Set(["comment"]), rs: new Set(["line_comment", "block_comment", "attribute_item"]), sh: new Set(["comment"]),
};

const IDENTIFIER_TYPES = new Set([
  "identifier", "type_identifier", "property_identifier", "field_identifier", "private_property_identifier", "word",
]);

const JS_KEYWORDS = new Set(
  ("break case catch class const continue debugger default delete do else enum export extends false " +
   "finally for function if implements import in instanceof interface let new null package private " +
   "protected public return static super switch this throw true try typeof var void while with yield").split(" "),
);

const STAGE5_MIN_SCORE = 0.75;
const BOUND_EPS = 1e-9;
const CLASS_WRAP_PREFIX = "class _ {\n";

interface RunItem { start: number; end: number; }
interface NodeSpanInfo {
  type: string; name: string; coreStart: number; coreEnd: number;
  exportStart: number | null; exportText: string | null;
  runWithoutExport: RunItem[]; runWithExport: RunItem[];
}

const lineStartOf = (text: string, pos: number): number => {
  const nl = text.lastIndexOf("\n", pos - 1);
  return nl >= 0 ? nl + 1 : 0;
};

function rustTypeBaseName(node: Parser.SyntaxNode | null): string | null {
  if (!node) return null;
  if (node.type === "type_identifier") return node.text;
  if (node.type === "generic_type") return rustTypeBaseName(node.childForFieldName("type"));
  if (node.type === "scoped_type_identifier") return rustTypeBaseName(node.childForFieldName("name"));
  return null;
}

function declarationName(node: Parser.SyntaxNode, family: AstFamily): string | null {
  if (!node.isNamed || !DECL_TYPES[family].has(node.type)) return null;
  if (family === "go" && node.type === "type_declaration") {
    const specs = node.namedChildren.filter((c) => c.type === "type_spec" || c.type === "type_alias");
    if (specs.length !== 1) return null;
    const n = specs[0]!.childForFieldName("name");
    return n && IDENTIFIER_TYPES.has(n.type) ? n.text : null;
  }
  if (family === "rs" && node.type === "impl_item") {
    const typeName = rustTypeBaseName(node.childForFieldName("type"));
    if (!typeName) return null;
    const traitNode = node.childForFieldName("trait");
    if (!traitNode) return typeName;
    const traitName = rustTypeBaseName(traitNode);
    return traitName ? `${traitName} for ${typeName}` : null;
  }
  const nameNode = node.childForFieldName("name");
  return nameNode && IDENTIFIER_TYPES.has(nameNode.type) ? nameNode.text : null;
}

function collectRunAbove(
  attachNode: Parser.SyntaxNode, attachStart: number, seedItems: readonly Parser.SyntaxNode[],
  source: string, family: AstFamily, shift: number,
): RunItem[] {
  const allowed = COMMENT_OR_DECORATOR[family];
  const items: RunItem[] = [];
  let nextStart = attachStart;
  for (let i = seedItems.length - 1; i >= 0; i -= 1) {
    const item = seedItems[i]!;
    if (/\r?\n[ \t]*\r?\n/.test(source.slice(item.endIndex, nextStart))) return items;
    items.unshift({ start: item.startIndex - shift, end: item.endIndex - shift });
    nextStart = item.startIndex;
  }
  for (let cur = attachNode; ; ) {
    const prev = cur.previousNamedSibling;
    if (!prev || !allowed.has(prev.type)) break;
    if (source.slice(lineStartOf(source, prev.startIndex), prev.startIndex).trim().length > 0) break;
    const gap = source.slice(prev.endIndex, nextStart);
    if (gap.trim().length > 0 || /\r?\n[ \t]*\r?\n/.test(gap)) break;
    items.unshift({ start: prev.startIndex - shift, end: prev.endIndex - shift });
    nextStart = prev.startIndex;
    cur = prev;
  }
  return items;
}

function leadingNonDecoratorChild(node: Parser.SyntaxNode): { start: number; decs: Parser.SyntaxNode[] } {
  const decs: Parser.SyntaxNode[] = [];
  for (const c of node.children) {
    if (c.type === "decorator") decs.push(c);
    else return { start: c.startIndex, decs };
  }
  return { start: node.startIndex, decs };
}

function extractNodeSpanInfo(node: Parser.SyntaxNode, name: string, source: string, family: AstFamily, shift = 0): NodeSpanInfo {
  const core =
    node.type === "class_declaration" || node.type === "abstract_class_declaration"
      ? leadingNonDecoratorChild(node)
      : { start: node.startIndex, decs: [] as Parser.SyntaxNode[] };
  const parent = node.parent;
  let decNode = node;
  if (family === "py" && parent?.type === "decorated_definition") {
    for (const c of parent.namedChildren) if (c.type === "decorator") core.decs.push(c);
    decNode = parent;
  }
  const runWithoutExport = collectRunAbove(decNode, core.start, core.decs, source, family, shift);

  let exportStart: number | null = null;
  let exportText: string | null = null;
  let runWithExport: RunItem[] = [];
  if (family === "ts" && parent?.type === "export_statement") {
    const exp = leadingNonDecoratorChild(parent);
    if (exp.start < core.start) {
      const prefix = source.slice(exp.start, core.start);
      if (/^(?:export\s+(?:default\s+)?)$/.test(prefix)) {
        exportStart = exp.start - shift;
        exportText = prefix;
        runWithExport = collectRunAbove(parent, exp.start, exp.decs, source, family, shift);
      }
    }
  }
  return {
    type: node.type, name, coreStart: core.start - shift, coreEnd: node.endIndex - shift,
    exportStart, exportText, runWithoutExport, runWithExport,
  };
}

function parseAnchorFromRoot(root: Parser.SyntaxNode, source: string, family: AstFamily): NodeSpanInfo | null {
  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const name = declarationName(node, family);
    if (name !== null) return node.hasError ? null : extractNodeSpanInfo(node, name, source, family, 0);
    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!);
  }
  return null;
}

function findOldAnchor(parser: Parser, oldString: string, family: AstFamily): NodeSpanInfo | null {
  const tree = parser.parse(oldString);
  try {
    const direct = parseAnchorFromRoot(tree.rootNode, oldString, family);
    if (direct !== null) return direct;
  } finally {
    tree.delete();
  }
  if (family !== "ts") return null;
  const wrapped = `${CLASS_WRAP_PREFIX}${oldString}\n}`;
  const wrappedTree = parser.parse(wrapped);
  try {
    if (wrappedTree.rootNode.hasError) return null;
    const body = wrappedTree.rootNode.firstNamedChild?.childForFieldName("body");
    for (const child of body?.namedChildren ?? []) {
      if (child.type !== "method_definition") continue;
      const name = declarationName(child, family);
      if (name !== null && !JS_KEYWORDS.has(name)) {
        return extractNodeSpanInfo(child, name, wrapped, family, CLASS_WRAP_PREFIX.length);
      }
    }
    return null;
  } finally {
    wrappedTree.delete();
  }
}

function findUniqueFileNode(parser: Parser, before: string, family: AstFamily, targetType: string, targetName: string): NodeSpanInfo | null {
  const tree = parser.parse(before);
  try {
    let hit: Parser.SyntaxNode | null = null;
    let count = 0;
    for (const node of tree.rootNode.descendantsOfType(targetType)) {
      if (declarationName(node, family) === targetName) { count += 1; hit = node; }
    }
    if (count === 0 || hit === null) return null;
    if (count > 1) throw new Error(`old_string matches ${count} declarations at stage 5; add more context`);
    return extractNodeSpanInfo(hit, targetName, before, family, 0);
  } finally {
    tree.delete();
  }
}

function lineSubCost(lineA: string, lineB: string, prevDiag: number, cellMin: number): number {
  if (prevDiag >= cellMin) return cellMin;
  if (lineA === lineB) return prevDiag;
  const maxL = Math.max(lineA.length, lineB.length, 1);
  const rem = cellMin - prevDiag;
  if (Math.abs(lineA.length - lineB.length) / maxL >= rem) return cellMin;
  if (rem >= 1) return prevDiag + boundedLevenshtein(lineA, lineB, maxL) / maxL;
  const maxD = Math.floor(rem * maxL + BOUND_EPS);
  const d = boundedLevenshtein(lineA, lineB, maxD);
  return d <= maxD ? prevDiag + d / maxL : cellMin;
}

function scoreAstSimilarity(oldAnchorText: string, fileNodeText: string): number {
  const a = oldAnchorText.split(/\r\n|\n/).map(normFuzzyLine);
  const b = fileNodeText.split(/\r\n|\n/).map(normFuzzyLine);
  const m = a.length;
  const n = b.length;
  const maxLines = Math.max(m, n, 1);
  const maxPenalty = maxLines * (1 - STAGE5_MIN_SCORE) + BOUND_EPS;
  if (Math.abs(m - n) > maxPenalty) return -1;
  if (m === n) {
    const fast = scoreStage4Window(b, a, 0, maxPenalty);
    if (fast >= STAGE5_MIN_SCORE - BOUND_EPS) return fast;
  }
  const maxShift = Math.floor(maxPenalty);
  const inf = maxPenalty + 10;
  const dp = new Float64Array(n + 1);
  for (let j = 1; j <= n; j += 1) dp[j] = j <= maxShift ? j : inf;
  for (let i = 1; i <= m; i += 1) {
    const lo = Math.max(1, i - maxShift);
    const hi = Math.min(n, i + maxShift);
    let prevDiag = dp[lo - 1]!;
    let left = lo === 1 ? ((dp[0] = i), i) : inf;
    let rowMin = left;
    for (let j = lo; j <= hi; j += 1) {
      const top = dp[j]!;
      const cellMin = top < left ? top + 1 : left + 1;
      const sub = lineSubCost(a[i - 1]!, b[j - 1]!, prevDiag, cellMin);
      const cur = sub < cellMin ? sub : cellMin;
      prevDiag = top;
      dp[j] = cur;
      left = cur;
      if (cur < rowMin) rowMin = cur;
    }
    if (hi < n) dp[hi + 1] = inf;
    if (rowMin > maxPenalty) return -1;
  }
  return 1 - dp[n]! / maxLines;
}

function runsMatch(oldString: string, oldRun: readonly RunItem[], before: string, fileTail: readonly RunItem[]): boolean {
  const oldLines = normalizeStage3Needle(oldString.slice(lineStartOf(oldString, oldRun[0]!.start), oldRun[oldRun.length - 1]!.end).split(/\r\n|\n/));
  const fileLines = normalizeStage3Needle(before.slice(lineStartOf(before, fileTail[0]!.start), fileTail[fileTail.length - 1]!.end).split(/\r\n|\n/));
  return oldLines.length === fileLines.length && oldLines.every((l, i) => l === fileLines[i]);
}

function matchPrefix(oldPrefix: string, before: string, fileSpanStart: number, stage2: Stage2Helpers): number | null {
  if (oldPrefix.trim().length === 0) return fileSpanStart;
  const lastNl = oldPrefix.lastIndexOf("\n");
  const fileLineStart = lineStartOf(before, fileSpanStart);
  const fileLineBefore = before.slice(fileLineStart, fileSpanStart);
  if (lastNl < 0) {
    const oldInline = oldPrefix.slice(leadingIndent(oldPrefix).length);
    const fileInline = fileLineBefore.slice(leadingIndent(fileLineBefore).length);
    return fileInline.endsWith(oldInline) ? fileSpanStart - oldInline.length : null;
  }
  const oldAnchorLinePre = oldPrefix.slice(lastNl + 1);
  if (oldAnchorLinePre.trim().length === 0) {
    if (fileLineBefore.trim().length > 0) return null;
  } else if (fileLineBefore.slice(leadingIndent(fileLineBefore).length) !== oldAnchorLinePre.slice(leadingIndent(oldAnchorLinePre).length)) {
    return null;
  }
  const normOldAbove = stage2.normalizeWithMap(oldPrefix.slice(0, lastNl + 1)).norm;
  const { norm: normFileAbove, map: aboveMap } = stage2.normalizeWithMap(before.slice(0, fileLineStart));
  if (!normFileAbove.endsWith(normOldAbove)) return null;
  const idx = normFileAbove.length - normOldAbove.length;
  return idx > 0 && normFileAbove[idx - 1] !== "\n" ? null : aboveMap[idx]!;
}

function matchSuffix(oldSuffix: string, before: string, fileSpanEnd: number, stage2: Stage2Helpers): number | null {
  if (oldSuffix.trim().length === 0) return fileSpanEnd;
  const normOldSuffix = stage2.normalizeWithMap(oldSuffix).norm;
  const fileAfter = before.slice(fileSpanEnd);
  const { norm: normFileAfter, map: afterMap } = stage2.normalizeWithMap(fileAfter);
  if (!normFileAfter.startsWith(normOldSuffix)) return null;
  if (!normOldSuffix.endsWith("\n") && normOldSuffix.length < normFileAfter.length && normFileAfter[normOldSuffix.length] !== "\n") {
    return null;
  }
  return fileSpanEnd + stage2.spanEnd(afterMap, fileAfter, normOldSuffix.length);
}

function applyAstReplacement(
  before: string,
  oldString: string,
  newString: string,
  fileMatchStart: number,
  fileMatchEnd: number,
  suffixBlank: boolean,
): string {
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  const matchLineStart = lineStartOf(before, fileMatchStart);
  const beforeOnLine = before.slice(matchLineStart, fileMatchStart);
  const baseIndent = leadingIndent(beforeOnLine);
  const newLines = suffixBlank ? splitNeedleAndNew(oldString, newString).newLines : newString.split(/\r\n|\n/);
  if (newLines.length === 0 && beforeOnLine === baseIndent) {
    if (fileMatchEnd < before.length) {
      const afterEol = before[fileMatchEnd] === "\r" && before[fileMatchEnd + 1] === "\n" ? fileMatchEnd + 2 : fileMatchEnd + 1;
      return before.slice(0, matchLineStart) + before.slice(afterEol);
    }
    const prevEnd = matchLineStart > 0 ? (before[matchLineStart - 2] === "\r" ? matchLineStart - 2 : matchLineStart - 1) : 0;
    return before.slice(0, prevEnd);
  }
  const reindented = reindentNewLines(newLines, baseIndent);
  if (beforeOnLine === baseIndent) return before.slice(0, matchLineStart) + reindented.join(eol) + before.slice(fileMatchEnd);
  const first = reindented[0]!.startsWith(baseIndent) ? reindented[0]!.slice(baseIndent.length) : reindented[0]!;
  return before.slice(0, fileMatchStart) + [first, ...reindented.slice(1)].join(eol) + before.slice(fileMatchEnd);
}

export async function planCascadeAstEdit(
  argsPath: string, before: string, oldString: string, newString: string, stage2: Stage2Helpers,
): Promise<CascadeEditPlan | null> {
  const loaded = await loadLanguage(argsPath);
  const family = loaded ? FAMILY_BY_WASM[loaded.wasmFile] : undefined;
  if (!loaded || !family) return null;
  const parser = new Parser();
  try {
    parser.setLanguage(loaded.language);
    const oldInfo = findOldAnchor(parser, oldString, family);
    if (!oldInfo) return null;
    const fileInfo = findUniqueFileNode(parser, before, family, oldInfo.type, oldInfo.name);
    if (!fileInfo) return null;
    const score = scoreAstSimilarity(oldString.slice(oldInfo.coreStart, oldInfo.coreEnd), before.slice(fileInfo.coreStart, fileInfo.coreEnd));
    if (score < STAGE5_MIN_SCORE - BOUND_EPS) return null;
    let oldSpanStart = oldInfo.coreStart, fileSpanStart = fileInfo.coreStart;
    let oldRun = oldInfo.runWithoutExport, fileRun = fileInfo.runWithoutExport;
    if (oldInfo.exportStart !== null && fileInfo.exportStart !== null && oldInfo.exportText!.replace(/\s+/g, " ") === fileInfo.exportText!.replace(/\s+/g, " ")) {
      oldSpanStart = oldInfo.exportStart; fileSpanStart = fileInfo.exportStart;
      oldRun = oldInfo.runWithExport; fileRun = fileInfo.runWithExport;
    }
    if (oldRun.length > 0 && fileRun.length >= oldRun.length) {
      const tail = fileRun.slice(fileRun.length - oldRun.length);
      if (runsMatch(oldString, oldRun, before, tail)) { oldSpanStart = oldRun[0]!.start; fileSpanStart = tail[0]!.start; }
    }
    const oldSuffix = oldString.slice(oldInfo.coreEnd);
    const fileMatchStart = matchPrefix(oldString.slice(0, oldSpanStart), before, fileSpanStart, stage2);
    const fileMatchEnd = fileMatchStart === null ? null : matchSuffix(oldSuffix, before, fileInfo.coreEnd, stage2);
    if (fileMatchStart === null || fileMatchEnd === null) return null;
    return {
      after: applyAstReplacement(before, oldString, newString, fileMatchStart, fileMatchEnd, oldSuffix.trim().length === 0),
      replacements: 1, matchStage: 5,
    };
  } finally {
    parser.delete();
  }
}

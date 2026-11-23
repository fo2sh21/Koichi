import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lineHash, splitLines } from "./hash.ts";

export interface StrReplace {
  oldString: string;
  newString: string;
}

export interface HashEdit {
  startLine: number;
  endLine: number;
  newText: string;
}

export interface BenchTask {
  id: string;
  file: string;
  instruction: string;
  strReplace: StrReplace;
  hashEdit: HashEdit;
  crlf?: boolean;
}

const T = (
  id: string,
  file: string,
  instruction: string,
  oldString: string,
  newString: string,
  startLine: number,
  endLine: number,
  newText: string,
  crlf?: boolean,
): BenchTask => ({
  id,
  file,
  instruction,
  strReplace: { oldString, newString },
  hashEdit: { startLine, endLine, newText },
  ...(crlf === true ? { crlf: true as const } : {}),
});

export const TASKS: BenchTask[] = [
  T("ts-single", "api.ts", 'In api.ts, change the /health endpoint body from "ok" to "healthy". Nothing else changes.',
    '"/health": () => new Response("ok", { status: 200 }),', '"/health": () => new Response("healthy", { status: 200 }),',
    2, 2, '  "/health": () => new Response("healthy", { status: 200 }),'),
  T("ts-block", "api.ts", "In api.ts statusOf, change the /users status from 200 to 201 and the fallback from 404 to 500.",
    '  if (path === "/health") return 200;\n  if (path === "/users") return 200;\n  return 404;',
    '  if (path === "/health") return 200;\n  if (path === "/users") return 201;\n  return 500;',
    7, 9, '  if (path === "/health") return 200;\n  if (path === "/users") return 201;\n  return 500;'),
  T("ts-insert", "api.ts", "In api.ts, insert a routePaths function right after statusOf that returns Object.keys(routes).",
    "  return 404;\n}",
    '  return 404;\n}\n\nexport function routePaths(): string[] {\n  return Object.keys(routes);\n}',
    10, 10, '}\n\nexport function routePaths(): string[] {\n  return Object.keys(routes);\n}'),
  T("py-single", "util.py", "In util.py average, change the empty-list result from 0 to 0.0.",
    "        return 0", "        return 0.0",
    10, 10, "        return 0.0"),
  T("py-indent", "util.py", "In util.py total, skip negative values: inside the for loop, before adding, add a guard that continues when x < 0.",
    "    for x in items:\n        s += x",
    "    for x in items:\n        if x < 0:\n            continue\n        s += x",
    3, 4, "    for x in items:\n        if x < 0:\n            continue\n        s += x"),
  T("py-rename", "util.py", "In util.py total only, rename the loop variable x to n (both the for line and its use).",
    "    for x in items:\n        s += x",
    "    for n in items:\n        s += n",
    3, 4, "    for n in items:\n        s += n"),
  T("go-single", "main.go", 'In main.go greeting, change "hello " to "hi ".',
    '\treturn "hello " + name', '\treturn "hi " + name',
    9, 9, '\treturn "hi " + name'),
  T("go-block", "main.go", "In main.go run, change the usage-branch exit code from 2 to 1.",
    '	if len(args) < 1 {\n		fmt.Println("usage: greet <name>")\n		return 2\n	}',
    '	if len(args) < 1 {\n		fmt.Println("usage: greet <name>")\n		return 1\n	}',
    13, 16, '	if len(args) < 1 {\n		fmt.Println("usage: greet <name>")\n		return 1\n	}'),
  T("go-insert", "main.go", 'In main.go, insert a version function returning "1.0.0" right after greeting.',
    '\treturn "hello " + name\n}',
    '\treturn "hello " + name\n}\n\nfunc version() string {\n\treturn "1.0.0"\n}',
    10, 10, '}\n\nfunc version() string {\n\treturn "1.0.0"\n}'),
  T("dup-second", "dup.ts", "In dup.ts priceB only, change tax from 8 to 10. Do not touch priceA.",
    "export function priceB(): number {\n  const base = 100;\n  const tax = 8;",
    "export function priceB(): number {\n  const base = 100;\n  const tax = 10;",
    9, 9, "  const tax = 10;"),
  T("dup-first", "dup.ts", "In dup.ts priceA only, add a handling fee: change its return to base + tax + 5. Do not touch priceB.",
    "export function priceA(): number {\n  const base = 100;\n  const tax = 8;\n  return base + tax;",
    "export function priceA(): number {\n  const base = 100;\n  const tax = 8;\n  return base + tax + 5;",
    4, 4, "  return base + tax + 5;"),
  T("dup-rename", "dup.ts", "In dup.ts priceB only, rename base to subtotal (declaration and return). Do not touch priceA.",
    "export function priceB(): number {\n  const base = 100;\n  const tax = 8;\n  return base + tax;",
    "export function priceB(): number {\n  const subtotal = 100;\n  const tax = 8;\n  return subtotal + tax;",
    7, 10,
    "export function priceB(): number {\n  const subtotal = 100;\n  const tax = 8;\n  return subtotal + tax;"),
  T("crlf-single", "settings.cfg", "In settings.cfg, change port from 8080 to 9090. Keep CRLF line endings.",
    "port = 8080", "port = 9090",
    3, 3, "port = 9090", true),
  T("crlf-block", "settings.cfg", "In settings.cfg [limits], change timeout from 30 to 60 and retries from 3 to 5. Keep CRLF line endings.",
    "timeout = 30\nretries = 3", "timeout = 60\nretries = 5",
    7, 8, "timeout = 60\nretries = 5", true),
  T("crlf-insert", "settings.cfg", "In settings.cfg, insert tls = true right after the port line. Keep CRLF line endings.",
    "port = 8080\nworkers = 4", "port = 8080\ntls = true\nworkers = 4",
    3, 3, "port = 8080\ntls = true", true),
  T("cards-single", "cards.ts", "In cards.ts, change the Pro card price from 29 to 39.",
    "  price: 29,", "  price: 39,",
    9, 9, "  price: 39,"),
  T("cards-dup-string", "cards.ts", 'In cards.ts, change only the Pro card cta from "Start" to "Go Pro". The Basic card keeps "Start".',
    '  title: "Pro",\n  price: 29,\n  cta: "Start",',
    '  title: "Pro",\n  price: 29,\n  cta: "Go Pro",',
    10, 10, '  cta: "Go Pro",'),
  T("cards-insert", "cards.ts", 'In cards.ts, add badge: "Popular", right after the Pro card price line.',
    '  title: "Pro",\n  price: 29,',
    '  title: "Pro",\n  price: 29,\n  badge: "Popular",',
    9, 9, '  price: 29,\n  badge: "Popular",'),
  T("py-nested", "db.py", 'In db.py Store.add, inside the if "id" not in row block, stamp row["v"] = 1 after the id line.',
    '        if "id" not in row:\n            row["id"] = len(self.rows) + 1',
    '        if "id" not in row:\n            row["id"] = len(self.rows) + 1\n            row["v"] = 1',
    8, 9, '        if "id" not in row:\n            row["id"] = len(self.rows) + 1\n            row["v"] = 1'),
  T("py-tail", "db.py", "In db.py Store.get, change the miss result from None to {}.",
    "        return None", "        return {}",
    17, 17, "        return {}"),
  T("py-guard", "db.py", 'In db.py Store.add, replace the empty-row guard body: raise ValueError("empty row") instead of returning False.',
    "        if not row:\n            return False",
    '        if not row:\n            raise ValueError("empty row")',
    6, 7, '        if not row:\n            raise ValueError("empty row")'),
  T("go-auth-single", "auth.go", 'In auth.go roleOf, change the default role from "guest" to "viewer".',
    '\treturn "guest"', '\treturn "viewer"',
    11, 11, '\treturn "viewer"'),
  T("go-auth-block", "auth.go", 'In auth.go check, narrow the admin bypass: return nil for admin only when need is not "owner".',
    '	if role == "admin" {\n		return nil\n	}',
    '	if role == "admin" && need != "owner" {\n		return nil\n	}',
    19, 21, '	if role == "admin" && need != "owner" {\n		return nil\n	}'),
  T("go-auth-insert", "auth.go", "In auth.go, insert an isAdmin helper right after roleOf that reports whether roleOf(user) is admin.",
    '\treturn "guest"\n}',
    '\treturn "guest"\n}\n\nfunc isAdmin(user string) bool {\n\treturn roleOf(user) == "admin"\n}',
    12, 12, '}\n\nfunc isAdmin(user string) bool {\n\treturn roleOf(user) == "admin"\n}'),
];

export function fixturesDir(): string {
  return join(import.meta.dir, "fixtures");
}

export function startContent(task: BenchTask): string {
  const raw = readFileSync(join(fixturesDir(), task.file), "utf8");
  if (task.crlf === true) return raw.replace(/\r?\n/g, "\r\n");
  return raw.replace(/\r\n/g, "\n");
}

function refsFor(task: BenchTask, start: string): { start: string; end: string } {
  const { lines } = splitLines(start);
  const s = lines[task.hashEdit.startLine - 1] as string;
  const e = lines[task.hashEdit.endLine - 1] as string;
  if (s === undefined || e === undefined) throw new Error(`task ${task.id}: line range outside fixture`);
  return { start: `${task.hashEdit.startLine}:${lineHash(s)}`, end: `${task.hashEdit.endLine}:${lineHash(e)}` };
}

export function expectedAfter(task: BenchTask): string {
  const start = startContent(task);
  const { lines } = splitLines(start);
  const eol = start.includes("\r\n") ? "\r\n" : "\n";
  const out = [...lines];
  const insert =
    task.hashEdit.newText === "" ? [] : task.hashEdit.newText.split(/\r\n|\n/);
  out.splice(task.hashEdit.startLine - 1, task.hashEdit.endLine - task.hashEdit.startLine + 1, ...insert);
  return out.join(eol);
}

export function stubHashEditArgs(task: BenchTask): { path: string; edits: { start: string; end?: string; content: string }[] } {
  const refs = refsFor(task, startContent(task));
  return {
    path: task.file,
    edits: [{ start: refs.start, end: refs.end, content: task.hashEdit.newText }],
  };
}

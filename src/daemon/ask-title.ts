const VERBS: Record<string, string> = {
  run_cmd: "Run",
  write_file: "Write",
  edit_file: "Edit",
  read_file: "Read",
  list_dir: "List",
  search_corpus: "Search",
  delete_path: "Delete",
  move_path: "Move",
  web_fetch: "Fetch",
  git_commit: "Commit",
  gh: "Run gh",
};

const SCOPES: Record<string, string> = {
  outside_root: "outside the project",
  amendment: "not on the allowlist",
  irreversible: "can't be undone",
  always_ask_class: "always asks",
  policy_file: "policy file",
};

const READ_PATH_TOOLS = new Set(["read_file", "list_dir", "search_corpus"]);

function scopeText(tool: string, askScope: string): string | undefined {
  if (askScope !== "amendment") return SCOPES[askScope];
  if (READ_PATH_TOOLS.has(tool)) return SCOPES.outside_root;
  return tool === "run_cmd" ? SCOPES.amendment : "beyond this task's limits";
}

export function askTitle(tool: string, target: string, askScope: string | undefined): string {
  const verb = VERBS[tool] ?? tool;
  const what = target.length > 0 && target !== tool ? `${verb} ${target}` : verb;
  const why = askScope !== undefined ? scopeText(tool, askScope) : undefined;
  return why !== undefined ? `${what} (${why})` : what;
}

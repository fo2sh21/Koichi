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
};

export function askTitle(tool: string, target: string, askScope: string | undefined): string {
  const verb = VERBS[tool] ?? tool;
  const what = target.length > 0 && target !== tool ? `${verb} ${target}` : verb;
  const why = askScope !== undefined ? SCOPES[askScope] : undefined;
  return why !== undefined ? `${what} (${why})` : what;
}

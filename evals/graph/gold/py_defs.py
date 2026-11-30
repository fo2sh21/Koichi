import ast
import json
import sys


def names_of(t):
    if isinstance(t, ast.Name):
        return [t.id]
    if isinstance(t, (ast.Tuple, ast.List)):
        out = []
        for e in t.elts:
            out += names_of(e)
        return out
    if isinstance(t, ast.Starred):
        return names_of(t.value)
    return []


def emit(defs, path, name, kind, node, container, local):
    d = {
        "file": path,
        "name": name,
        "kind": kind,
        "line": node.lineno,
        "endLine": node.end_lineno if node.end_lineno is not None else node.lineno,
        "local": local,
    }
    if container is not None:
        d["container"] = container
    defs.append(d)


def walk(node, path, defs, container, scope):
    for child in ast.iter_child_nodes(node):
        if isinstance(child, ast.ClassDef):
            emit(defs, path, child.name, "class", child, container, scope == "func")
            walk(child, path, defs, child.name, "class")
        elif isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
            kind = "function" if scope == "module" else "method"
            emit(defs, path, child.name, kind, child, container, scope == "func")
            walk(child, path, defs, child.name, "func")
        elif isinstance(child, ast.Assign):
            if scope == "func":
                walk(child, path, defs, container, scope)
                continue
            for n in names_of(child.targets[0]) if len(child.targets) == 1 else sum([names_of(t) for t in child.targets], []):
                if scope == "module":
                    emit(defs, path, n, "constant" if n.isupper() else "variable", child, None, False)
                else:
                    emit(defs, path, n, "field", child, container, False)
        elif isinstance(child, ast.AnnAssign):
            if scope != "func" and isinstance(child.target, ast.Name):
                n = child.target.id
                if scope == "module":
                    emit(defs, path, n, "constant" if n.isupper() else "variable", child, None, False)
                else:
                    emit(defs, path, n, "field", child, container, False)
        else:
            walk(child, path, defs, container, scope)


def process(path):
    with open(path, "r", encoding="utf-8") as f:
        source = f.read()
    tree = ast.parse(source, filename=path)
    defs = []
    walk(tree, path, defs, None, "module")
    for d in defs:
        print(json.dumps(d))


def main():
    for line in sys.stdin:
        path = line.strip()
        if not path:
            continue
        try:
            process(path)
        except (SyntaxError, UnicodeDecodeError, OSError) as e:
            print(f"skip {path}: {e}", file=sys.stderr)


main()

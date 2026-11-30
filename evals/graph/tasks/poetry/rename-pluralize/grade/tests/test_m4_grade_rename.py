import pathlib
import re

import poetry.utils.helpers as helpers


def test_renamed() -> None:
    assert hasattr(helpers, "plural_suffix")
    assert not hasattr(helpers, "pluralize")
    src = pathlib.Path(__file__).resolve().parents[1] / "src"
    hits = [str(p) for p in src.rglob("*.py") if re.search(r"\bpluralize\b", p.read_text(encoding="utf-8"))]
    assert hits == []
    assert helpers.plural_suffix(1, "x") == "x" and helpers.plural_suffix(2, "x") == "xs"

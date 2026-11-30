import pathlib
import re

import poetry.utils.helpers as helpers


def test_renamed() -> None:
    assert hasattr(helpers, "format_package_version")
    assert not hasattr(helpers, "get_package_version_display_string")
    src = pathlib.Path(__file__).resolve().parents[1] / "src"
    hits = [str(p) for p in src.rglob("*.py") if re.search(r"\bget_package_version_display_string\b", p.read_text(encoding="utf-8"))]
    assert hits == []
    assert callable(helpers.format_package_version)

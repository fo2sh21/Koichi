from poetry.utils.helpers import get_highest_priority_hash_type


def test_upper_case_names() -> None:
    assert get_highest_priority_hash_type({"SHA256", "MD5"}, "a.whl") == "sha256"
    assert get_highest_priority_hash_type({"Sha512", "sha256"}, "a.whl") == "sha512"


def test_lower_case_unchanged() -> None:
    assert get_highest_priority_hash_type({"sha256", "md5"}, "a.whl") == "sha256"

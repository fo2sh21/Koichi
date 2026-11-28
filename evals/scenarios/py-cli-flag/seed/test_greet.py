import subprocess
import sys
import unittest


def run_greet(*args: str) -> str:
    out = subprocess.run(
        [sys.executable, "greet.py", *args],
        capture_output=True,
        text=True,
        check=True,
    )
    return out.stdout.strip()


class TestGreet(unittest.TestCase):
    def test_default(self) -> None:
        self.assertEqual(run_greet(), "Hello, world!")

    def test_name(self) -> None:
        self.assertEqual(run_greet("--name", "Ada"), "Hello, Ada!")


if __name__ == "__main__":
    unittest.main()

"""Keep all browser scripts and fixture-driven UI cases in the existing CI gate."""
from pathlib import Path
import subprocess
import unittest


class FrontendGate(unittest.TestCase):
    def test_script_syntax_and_frontend_contracts(self):
        root = Path(__file__).resolve().parent.parent
        for script in sorted((root / "static").glob("*.js")):
            with self.subTest(script=script.name):
                subprocess.run(["node", "--check", str(script)], cwd=root, check=True)
        subprocess.run(["node", "--test", "tests/test_frontend.js"], cwd=root, check=True)

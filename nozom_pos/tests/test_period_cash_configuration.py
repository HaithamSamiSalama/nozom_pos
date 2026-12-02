"""Cash drawer configuration regression tests."""

import ast
import unittest
from pathlib import Path


class CashConfigurationTests(unittest.TestCase):

    def setUp(self):
        path = (
            Path(__file__).parents[1]
            / "api/closing.py"
        )

        tree = ast.parse(path.read_text())

        opening = next(
            n for n in tree.body
            if isinstance(n, ast.FunctionDef)
            and n.name == "submit_opening_entry"
        )

        guards = [
            n for n in ast.walk(opening)
            if isinstance(n, ast.If)
            and ast.unparse(n.test)
            == "len(cash_modes) > 1"
        ]

        self.assertEqual(len(guards), 1)

        self.guard = compile(
            ast.Module(
                body=[guards[0]],
                type_ignores=[],
            ),
            str(path),
            "exec",
        )

    def check_modes(self, modes, balance):

        class FakeFrappe:

            @staticmethod
            def throw(message):
                raise ValueError(message)

        exec(
            self.guard,
            {
                "cash_modes": modes,
                "denom_total": balance,
                "frappe": FakeFrappe(),
                "_": lambda message: message,
            },
        )

    def test_single_cash_mode(self):
        self.check_modes(["Cash"], 50.0)

    def test_single_cash_mode_zero_balance(self):
        self.check_modes(["Cash"], 0.0)

    def test_multiple_cash_modes(self):
        with self.assertRaises(ValueError):
            self.check_modes(["Cash", "Delivery Cash"], 50.0)

    def test_multiple_cash_modes_zero_balance(self):
        with self.assertRaises(ValueError):
            self.check_modes(["Cash", "Delivery Cash"], 0.0)

    def test_cashless_profile(self):
        self.check_modes([], 0.0)


if __name__ == "__main__":
    unittest.main()

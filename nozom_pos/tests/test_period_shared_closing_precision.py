"""Regression tests for shared closing precision protection."""

import ast
import unittest
from pathlib import Path
from decimal import Decimal
from copy import deepcopy

from nozom_pos.api.period_money_precision import (
    normalize_payment_rows,
)
from nozom_pos.api.period_drawer_plan import money


class SharedClosingPrecisionTests(unittest.TestCase):

    def test_nonzero_opening_balance(self):
        rows = [{
            "mode_of_payment": "Cash",
            "opening_amount": 50.50,
            "sales_amount": 1182.1299999999999,
            "expected_amount": 1232.6299999999999,
            "closing_amount": 1232.6299999999999,
            "difference": 0.0,
        }]

        row = normalize_payment_rows(rows)[0]

        self.assertEqual(
            money(row["expected_amount"]),
            money(row["opening_amount"])
            + money(row["sales_amount"]),
        )

    def test_multiple_modes(self):
        rows = [
            {
                "mode_of_payment": "Cash",
                "sales_amount": 0.1 + 0.2,
            },
            {
                "mode_of_payment": "Talabat Tgo",
                "sales_amount": 1182.1299999999999,
            },
        ]

        original = deepcopy(rows)
        result = normalize_payment_rows(rows)

        total = sum(
            (money(r["sales_amount"]) for r in result),
            Decimal("0"),
        )

        self.assertEqual(total, Decimal("1182.43"))
        self.assertEqual(rows, original)

    def test_refund_adjusted_amount(self):
        rows = [{
            "mode_of_payment": "Credit Card",
            "sales_amount": 100.30 - 20.10,
        }]

        result = normalize_payment_rows(rows)[0]

        self.assertEqual(
            money(result["sales_amount"]),
            Decimal("80.20"),
        )

    def test_three_decimal_currency(self):
        rows = [{
            "mode_of_payment": "Cash",
            "opening_amount": 1.234,
            "sales_amount": 0.111,
            "expected_amount": 1.234 + 0.111,
        }]

        result = normalize_payment_rows(
            rows, precision=3
        )[0]

        self.assertEqual(
            money(result["expected_amount"], precision=3),
            Decimal("1.345"),
        )

    def test_real_excess_precision_remains_invalid(self):
        row = normalize_payment_rows([
            {"sales_amount": 1182.129}
        ])[0]

        with self.assertRaises(ValueError):
            money(row["sales_amount"])

    def test_shared_preparation_order(self):
        path = (
            Path(__file__).parents[1]
            / "api" / "closing.py"
        )

        source = path.read_text()

        node = next(
            n for n in ast.parse(source).body
            if isinstance(n, ast.FunctionDef)
            and n.name == "_prepare_closing_doc"
        )

        body = ast.get_source_segment(source, node)

        self.assertLess(
            body.index("normalize_payment_rows("),
            body.index("closing_amounts = dict"),
        )

        self.assertLess(
            body.index("normalize_payment_rows("),
            body.index('closing.set("pos_invoices"'),
        )


if __name__ == "__main__":
    unittest.main()

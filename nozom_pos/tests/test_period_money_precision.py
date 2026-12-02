"""Permanent regression tests for POS monetary precision."""

import unittest
from decimal import Decimal
from copy import deepcopy

from nozom_pos.api.period_money_precision import (
    normalize_float_noise,
    normalize_payment_rows,
)

from nozom_pos.api.period_drawer_plan import (
    money,
    build_drawer_plan,
)

from nozom_pos.api.period_cashflow_preview import (
    combine_cashflow_preview,
)


class TestPeriodMoneyPrecision(unittest.TestCase):

    def test_fantazia_noise(self):
        self.assertEqual(
            normalize_float_noise(1182.1299999999999),
            1182.13,
        )

    def test_binary_addition(self):
        self.assertEqual(
            normalize_float_noise(0.1 + 0.2),
            0.3,
        )

    def test_excess_precision_rejected(self):
        for raw in (
            1182.129,
            1182.131,
            0.001,
            1182.13000001,
            "1182.1299999999999",
            Decimal("1182.129"),
        ):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    money(normalize_float_noise(raw))

    def test_invalid_numbers_rejected(self):
        for raw in (
            float("nan"),
            float("inf"),
            float("-inf"),
            True,
        ):
            with self.assertRaises(ValueError):
                money(normalize_float_noise(raw))

    def test_three_decimal_precision(self):
        result = normalize_float_noise(
            1.2340000000000002,
            precision=3,
        )

        self.assertEqual(
            money(result, precision=3),
            Decimal("1.234"),
        )

        with self.assertRaises(ValueError):
            money(
                normalize_float_noise(
                    1.2345, precision=3
                ),
                precision=3,
            )

    def test_no_input_mutation(self):
        rows = [{
            "mode_of_payment": "Cash",
            "sales_amount": 0.1 + 0.2,
            "expected_amount": 0.1 + 0.2,
        }]

        original = deepcopy(rows)
        normalized = normalize_payment_rows(rows)

        self.assertEqual(rows, original)
        self.assertIsNot(rows[0], normalized[0])
        self.assertEqual(
            normalized[0]["sales_amount"], 0.3
        )

    def test_fantazia_full_regression(self):
        cases = [
            (1182.1299999999999, "2541.03", "2758.03"),
            (1298.33, "2657.23", "2874.23"),
        ]

        for talabat, current, total in cases:
            with self.subTest(talabat=talabat):
                amounts = {
                    "Cash": 415.5,
                    "Credit Card": 447.0,
                    "Bank Transfer": 0.0,
                    "Talabat Tgo": talabat,
                    "طلبات كاش": 110.0,
                    "طلبات مدفوع": 386.4,
                }

                rows = [
                    {
                        "mode_of_payment": mode,
                        "opening_amount": 0.0,
                        "sales_amount": amount,
                        "expected_amount": amount,
                        "closing_amount": amount,
                        "difference": 0.0,
                        "type": "General",
                    }
                    for mode, amount in amounts.items()
                ]

                rows = normalize_payment_rows(rows)

                previous = {
                    "ready_for_closing": True,
                    "previous_period_by_mode": {
                        "Bank Transfer": "217.00",
                    },
                    "previous_period_total": "217.00",
                    "failures": [],
                }

                flow = combine_cashflow_preview(
                    current_payments=rows,
                    previous=previous,
                )

                self.assertEqual(
                    Decimal(flow["current_period_collections"]),
                    Decimal(current),
                )

                self.assertEqual(
                    Decimal(flow["prior_period_collections"]),
                    Decimal("217.00"),
                )

                self.assertEqual(
                    Decimal(flow["receipt_preview_total"]),
                    Decimal(total),
                )

                plan = build_drawer_plan(
                    payment_rows=rows,
                    cashflow=flow,
                )

                self.assertTrue(plan["ready"])
                self.assertFalse(plan["write_authorized"])
                self.assertFalse(
                    plan["closing_expected_amount_modified"]
                )
                self.assertFalse(
                    flow["accounting_entries_created"]
                )

                bad = deepcopy(flow)
                bad["current_period_collections"] = str(
                    Decimal(current) + Decimal("0.01")
                )

                blocked = build_drawer_plan(
                    payment_rows=rows,
                    cashflow=bad,
                )

                self.assertFalse(blocked["ready"])
                self.assertEqual(
                    blocked["reason"],
                    "CURRENT_TOTAL_MISMATCH",
                )


if __name__ == "__main__":
    unittest.main()

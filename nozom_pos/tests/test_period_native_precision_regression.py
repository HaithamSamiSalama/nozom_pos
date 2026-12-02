"""Regression protection for Fantazia native closing precision."""

import ast
import unittest

from pathlib import Path
from copy import deepcopy
from decimal import Decimal
from unittest.mock import patch

from nozom_pos.api.period_money_precision import (
    normalize_payment_rows,
    exact_payment_difference,
)

from nozom_pos.api.period_cashflow_preview import (
    combine_cashflow_preview,
)

from nozom_pos.api.period_drawer_submit_preflight import (
    build_submission_preflight,
)

from nozom_pos.api.period_native_collection_candidate import (
    validate_unsaved_native_draft,
    PriorCollectionDraftMismatch,
    _amount,
)

from nozom_pos.api.period_prior_closing_runtime import (
    strict_match_native_rows,
    verify_native_submit,
)


class FakeDraft(dict):

    name = "NOZOM-TEST-CLOSING"
    pos_opening_entry = "NOZOM-TEST-OPENING"

    def is_new(self):
        return True


class NativePrecisionRegressionTests(unittest.TestCase):

    def setUp(self):

        self.amounts = {
            "Cash": 415.5,
            "Credit Card": 663.0,
            "Bank Transfer": 0.0,
            "Talabat Tgo": 1474.02,
            "طلبات كاش": 175.6,
            "طلبات مدفوع": 759.0500000000001,
        }

        self.rows = normalize_payment_rows([
            {
                "mode_of_payment": mode,
                "opening_amount": 0.0,
                "sales_amount": amount,
                "expected_amount": amount,
                "closing_amount": amount,
                "difference": 0.0,
                "type": (
                    "Cash" if mode == "Cash"
                    else "General"
                ),
            }
            for mode, amount in self.amounts.items()
        ])

        self.previous = {
            "ready_for_closing": True,
            "previous_period_by_mode": {
                "Bank Transfer": "217.00",
            },
            "previous_period_total": "217.00",
            "failures": [],
        }

        self.flow = combine_cashflow_preview(
            current_payments=self.rows,
            previous=self.previous,
        )

        self.counts = [
            {
                "mode_of_payment": row["mode_of_payment"],
                "closing_amount": (
                    306.5
                    if row["mode_of_payment"] == "Cash"
                    else 217.0
                    if row["mode_of_payment"] == "Bank Transfer"
                    else row["expected_amount"]
                ),
            }
            for row in self.rows
        ]

    def build_preflight(self, denomination_total=None):

        return build_submission_preflight(
            payment_rows=self.rows,
            cashflow=self.flow,
            reconciliation_rows=self.counts,
            cash_modes=["Cash"],
            denomination_total=denomination_total,
        )

    def make_draft(self):

        actuals = {
            r["mode_of_payment"]: r["closing_amount"]
            for r in self.counts
        }

        native_rows = []

        for row in self.rows:
            actual = actuals[row["mode_of_payment"]]

            native_rows.append({
                "mode_of_payment": row["mode_of_payment"],
                "opening_amount": row["opening_amount"],
                "expected_amount": row["expected_amount"],
                "closing_amount": actual,
                "difference": exact_payment_difference(
                    actual, row["expected_amount"]
                ),
            })

        return FakeDraft({
            "pos_opening_entry": "NOZOM-TEST-OPENING",
            "docstatus": 0,
            "payment_reconciliation": native_rows,
        })

    def test_original_native_precision_error(self):

        with self.assertRaises(PriorCollectionDraftMismatch):
            _amount(759.0500000000001)

        self.assertEqual(
            _amount(self.rows[-1]["expected_amount"]),
            Decimal("759.05"),
        )

    def test_exact_zero_difference(self):

        self.assertEqual(
            exact_payment_difference(759.05, 759.05),
            0.0,
        )

    def test_fractional_shortage(self):

        self.assertEqual(
            exact_payment_difference(100.10, 100.30),
            -0.20,
        )

    def test_fractional_surplus(self):

        self.assertEqual(
            exact_payment_difference(100.30, 100.10),
            0.20,
        )

    def test_no_silent_rounding(self):

        result = exact_payment_difference(
            759.051, 759.05
        )

        self.assertEqual(
            Decimal(str(result)),
            Decimal("0.001"),
        )

        with self.assertRaises(PriorCollectionDraftMismatch):
            _amount(result)

    def test_invalid_amounts_rejected(self):

        for raw in (
            float("nan"),
            float("inf"),
            float("-inf"),
            True,
            None,
        ):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    exact_payment_difference(raw, 0)

    def test_current_and_prior_totals(self):

        self.assertEqual(
            Decimal(self.flow["current_period_collections"]),
            Decimal("3487.17"),
        )

        self.assertEqual(
            Decimal(self.flow["prior_period_collections"]),
            Decimal("217.00"),
        )

        self.assertEqual(
            Decimal(self.flow["receipt_preview_total"]),
            Decimal("3704.17"),
        )

    def test_native_review_both_cash_count_methods(self):

        for total in (None, "306.50"):

            with self.subTest(total=total):

                preflight = self.build_preflight(total)
                draft = self.make_draft()

                original = deepcopy(draft)

                result = validate_unsaved_native_draft(
                    draft=draft,
                    opening_name=draft.pos_opening_entry,
                    verified_preflight=preflight,
                )

                self.assertTrue(result["review_only"])
                self.assertFalse(result["write_authorized"])
                self.assertFalse(result["submission_authorized"])
                self.assertEqual(draft, original)

                rows = result["candidate_payment_reconciliation"]

                by_mode = {
                    r["mode_of_payment"]: r
                    for r in rows
                }

                self.assertEqual(
                    by_mode["Bank Transfer"]["expected_amount"],
                    217.0,
                )

                self.assertEqual(
                    by_mode["Bank Transfer"]["difference"],
                    0.0,
                )

                self.assertEqual(
                    by_mode["Cash"]["difference"],
                    -109.0,
                )

                self.assertEqual(
                    by_mode["طلبات مدفوع"]["difference"],
                    0.0,
                )

                self.assertEqual(
                    sum(
                        Decimal(str(r["expected_amount"]))
                        for r in rows
                    ),
                    Decimal("3704.17"),
                )

    def test_before_submit_verification(self):

        preflight = self.build_preflight()

        proposed = preflight[
            "native_reconciliation_preview"
        ]["proposed_payment_reconciliation"]

        draft = self.make_draft()

        draft["payment_reconciliation"] = deepcopy(proposed)

        context = {
            "closing": draft.name,
            "opening": draft.pos_opening_entry,
            "payment_reconciliation": self.counts,
            "cash_denominations": None,
        }

        with patch(
            "nozom_pos.api.period_prior_closing_runtime."
            "validated_closing_plan",
            return_value=proposed,
        ):

            self.assertTrue(
                verify_native_submit(draft, context)
            )

            draft["payment_reconciliation"][0][
                "expected_amount"
            ] += 0.01

            with self.assertRaises(ValueError):
                verify_native_submit(draft, context)

    def test_native_baseline_mismatch_rejected(self):

        preflight = self.build_preflight()
        draft = self.make_draft()

        draft["payment_reconciliation"][0][
            "expected_amount"
        ] = 415.51

        with self.assertRaises(PriorCollectionDraftMismatch):
            validate_unsaved_native_draft(
                draft=draft,
                opening_name=draft.pos_opening_entry,
                verified_preflight=preflight,
            )

    def test_denomination_mismatch_rejected(self):

        with self.assertRaises(ValueError):
            self.build_preflight("306.51")

    def test_shared_source_integration(self):

        path = Path(__file__).parents[1] / "api/closing.py"

        source = path.read_text()

        node = next(
            n for n in ast.parse(source).body
            if isinstance(n, ast.FunctionDef)
            and n.name == "_prepare_closing_doc"
        )

        body = ast.get_source_segment(source, node)

        self.assertIn("normalize_payment_rows(", body)
        self.assertIn("exact_payment_difference(", body)

        self.assertLess(
            body.index("normalize_payment_rows("),
            body.index("exact_payment_difference("),
        )

        self.assertNotIn("fantaz.nozom.cloud", body)


if __name__ == "__main__":
    unittest.main()

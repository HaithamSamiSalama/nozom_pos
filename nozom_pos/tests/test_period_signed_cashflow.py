
import unittest
from decimal import Decimal

from nozom_pos.api.period_cashflow_preview import (
    combine_cashflow_preview,
)
from nozom_pos.api.period_drawer_plan import (
    build_drawer_plan,
)


class SignedCashflowTests(unittest.TestCase):

    def setUp(self):
        self.rows = [
            {
                "mode_of_payment": "Cash",
                "opening_amount": 0,
                "sales_amount": -320,
                "expected_amount": -320,
            },
            {
                "mode_of_payment": "Credit Card",
                "opening_amount": 0,
                "sales_amount": 1120,
                "expected_amount": 1120,
            },
        ]

        self.previous = {
            "ready_for_closing": True,
            "previous_period_by_mode": {},
            "previous_period_total": "0",
        }

    def flow(self):
        return combine_cashflow_preview(
            current_payments=self.rows,
            previous=self.previous,
        )

    def test_hadad_cross_mode_refund(self):
        flow = self.flow()
        self.assertEqual(
            Decimal(flow["current_period_collections"]),
            Decimal("800"),
        )

        modes = {
            r["mode_of_payment"]: r
            for r in flow["by_mode"]
        }

        self.assertEqual(
            Decimal(modes["Cash"]["current_period_collections"]),
            Decimal("-320"),
        )

        plan = build_drawer_plan(
            payment_rows=self.rows,
            cashflow=flow,
        )

        self.assertTrue(plan["ready"])
        self.assertFalse(plan["write_authorized"])

        cash = next(
            r for r in plan["proposed_payment_reconciliation"]
            if r["mode_of_payment"] == "Cash"
        )

        self.assertEqual(
            Decimal(cash["proposed_expected_amount"]),
            Decimal("-320"),
        )

    def test_negative_current_with_prior_receipts(self):
        self.previous["previous_period_by_mode"] = {
            "Cash": "50"
        }
        self.previous["previous_period_total"] = "50"

        flow = self.flow()

        plan = build_drawer_plan(
            payment_rows=self.rows,
            cashflow=flow,
        )

        self.assertTrue(plan["ready"])

        cash = next(
            r for r in plan["proposed_payment_reconciliation"]
            if r["mode_of_payment"] == "Cash"
        )

        self.assertEqual(
            Decimal(cash["proposed_expected_amount"]),
            Decimal("-270"),
        )

    def test_negative_prior_still_rejected(self):
        self.previous["previous_period_by_mode"] = {
            "Cash": "-10"
        }
        self.previous["previous_period_total"] = "-10"

        with self.assertRaisesRegex(
            ValueError, "NEGATIVE_PRIOR_COLLECTION"
        ):
            self.flow()

    def test_negative_opening_still_rejected(self):
        self.rows[0]["opening_amount"] = -10
        self.rows[0]["expected_amount"] = -330

        plan = build_drawer_plan(
            payment_rows=self.rows,
            cashflow=self.flow(),
        )

        self.assertFalse(plan["ready"])

    def test_inconsistent_expected_still_rejected(self):
        self.rows[0]["expected_amount"] = 320

        plan = build_drawer_plan(
            payment_rows=self.rows,
            cashflow=self.flow(),
        )

        self.assertFalse(plan["ready"])

    def test_refund_only_period(self):
        self.rows = [self.rows[0]]

        flow = self.flow()

        self.assertEqual(
            Decimal(flow["current_period_collections"]),
            Decimal("-320"),
        )

        self.assertTrue(
            build_drawer_plan(
                payment_rows=self.rows,
                cashflow=flow,
            )["ready"]
        )

    def test_unverified_prior_remains_blocked(self):
        self.previous["ready_for_closing"] = False

        flow = self.flow()

        self.assertTrue(flow["requires_review"])

        self.assertFalse(
            build_drawer_plan(
                payment_rows=self.rows,
                cashflow=flow,
            )["ready"]
        )

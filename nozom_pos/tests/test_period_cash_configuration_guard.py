"""Cash configuration guard regression tests."""

import unittest
from types import SimpleNamespace
from unittest.mock import patch, Mock

from nozom_pos.api import period_cash_configuration_guard as guard


class CashConfigurationGuardTests(unittest.TestCase):

    def test_single_cash_allowed(self):
        guard.validate_cash_modes(["Cash"])

    def test_cashless_allowed(self):
        guard.validate_cash_modes([])

    def test_multiple_cash_rejected(self):
        with self.assertRaises(ValueError):
            guard.validate_cash_modes([
                "Cash", "Delivery Cash"
            ])

    def test_active_cash_change_rejected(self):
        with self.assertRaises(ValueError):
            guard.validate_active_change(
                ["Cash"],
                ["Cash", "Delivery Cash"],
                True,
            )

    def test_active_cash_removal_rejected(self):
        with self.assertRaises(ValueError):
            guard.validate_active_change(
                ["Cash"], [], True
            )

    def test_unchanged_configuration_allowed(self):
        guard.validate_active_change(
            ["Cash"], ["Cash"], True
        )

    def test_inactive_configuration_change_allowed(self):
        guard.validate_active_change(
            [], ["Cash"], False
        )

    def test_cash_resolver(self):
        types = {
            "Cash": "Cash",
            "Card": "Bank",
            "Delivery": "General",
        }

        result = guard.cash_modes(
            types.keys(),
            types.get,
        )

        self.assertEqual(result, {"Cash"})

    def test_mode_update_with_active_profile_blocked(self):
        import frappe

        doc = SimpleNamespace(
            name="Delivery Cash",
            type="Cash",
            get_doc_before_save=lambda: SimpleNamespace(
                type="General"
            ),
        )

        with patch.object(
            frappe, "get_all",
            return_value=["Shop"],
        ), patch.object(
            guard, "_openings",
            return_value=[
                SimpleNamespace(
                    name="OPEN-1",
                    pos_profile="Shop",
                )
            ],
        ), patch.object(
            guard, "_throw",
            side_effect=ValueError("BLOCKED"),
        ):
            with self.assertRaises(ValueError):
                guard.validate_mode_of_payment_cash_configuration(
                    doc
                )

    def test_non_cash_type_change_allowed(self):
        doc = SimpleNamespace(
            name="Card",
            type="Bank",
            get_doc_before_save=lambda: SimpleNamespace(
                type="General"
            ),
        )

        guard.validate_mode_of_payment_cash_configuration(doc)

    def test_cash_type_unchanged_allowed(self):
        doc = SimpleNamespace(
            name="Cash",
            type="Cash",
            get_doc_before_save=lambda: SimpleNamespace(
                type="Cash"
            ),
        )

        guard.validate_mode_of_payment_cash_configuration(doc)

    def test_profile_cannot_add_second_cash_mode(self):
        doc = Mock()
        doc.get.return_value = [
            SimpleNamespace(mode_of_payment="Cash"),
            SimpleNamespace(mode_of_payment="Delivery Cash"),
        ]
        doc.get_doc_before_save.return_value = None

        with patch.object(
            guard, "_payment_type", return_value="Cash"
        ), patch.object(
            guard, "_throw",
            side_effect=ValueError("BLOCKED"),
        ):
            with self.assertRaises(ValueError):
                guard.validate_pos_profile_cash_configuration(doc)


if __name__ == "__main__":
    unittest.main()

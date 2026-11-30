import unittest
from nozom_pos.api.period_policy import (resolve_policy, invoice_closing_decision,
    can_offer_prior_collection, PeriodPolicyError)


class PeriodPolicyTests(unittest.TestCase):
    def test_default_preserves_closing(self):
        p = resolve_policy()
        self.assertTrue(p.post_unpaid_on_closing)
        self.assertFalse(p.allow_previous_period_collections)
    def test_default_invoice_included_even_unpaid(self):
        self.assertEqual(invoice_closing_decision(resolve_policy(), {'docstatus': 1, 'outstanding_amount': 50}), 'INCLUDE_STANDARD_CLOSING')
    def test_unimplemented_defer_denied(self):
        with self.assertRaisesRegex(PeriodPolicyError, 'DEFERRED_POSTING_NOT_IMPLEMENTED'):
            resolve_policy({'post_unpaid_on_closing': False})
    def test_even_engine_ready_cannot_skip_without_integration(self):
        p = resolve_policy({'post_unpaid_on_closing': False}, deferred_engine_ready=True)
        with self.assertRaisesRegex(PeriodPolicyError, 'DEFERRAL_REQUIRES_ACCOUNTING_INTEGRATION'):
            invoice_closing_decision(p, {'docstatus': 1})
    def test_previous_collection_off(self):
        self.assertFalse(can_offer_prior_collection(resolve_policy(), source_outstanding=True, consolidated=True, server_eligible=True))
    def test_previous_collection_on_only_when_eligible(self):
        p = resolve_policy({'allow_previous_period_collections': True})
        self.assertTrue(can_offer_prior_collection(p, source_outstanding=True, consolidated=True, server_eligible=True))
        self.assertFalse(can_offer_prior_collection(p, source_outstanding=False, consolidated=True, server_eligible=True))
        self.assertFalse(can_offer_prior_collection(p, source_outstanding=True, consolidated=False, server_eligible=True))
        self.assertFalse(can_offer_prior_collection(p, source_outstanding=True, consolidated=True, server_eligible=False))
    def test_separate_reporting_required(self):
        with self.assertRaisesRegex(PeriodPolicyError, 'PRIOR_COLLECTIONS_REQUIRE_SEPARATE_REPORTING'):
            resolve_policy({'allow_previous_period_collections': True, 'separate_previous_period_receipts': False})
    def test_wrong_boolean_denied(self):
        with self.assertRaisesRegex(PeriodPolicyError, 'INVALID_BOOLEAN'):
            resolve_policy({'post_unpaid_on_closing': 'false'})
    def test_unexpected_flag_denied(self):
        with self.assertRaisesRegex(PeriodPolicyError, 'UNKNOWN_POLICY_KEYS'):
            resolve_policy({'dangerously_skip_validation': True})
    def test_snapshot_stable(self):
        self.assertEqual(resolve_policy().snapshot()['policy_version'], 1)
    def test_unsubmitted_denied(self):
        with self.assertRaisesRegex(PeriodPolicyError, 'ONLY_SUBMITTED_INVOICES'):
            invoice_closing_decision(resolve_policy(), {'docstatus': 0})
    def test_no_mutation(self):
        d = {'post_unpaid_on_closing': '1'}
        resolve_policy(d)
        self.assertEqual(d, {'post_unpaid_on_closing': '1'})


if __name__ == '__main__':
    unittest.main()

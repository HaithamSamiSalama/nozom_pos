import copy
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from nozom_pos.api.period_policy import PeriodPolicyError
from nozom_pos.api.period_policy_snapshot import build_opening_policy_snapshot, validate_opening_policy_snapshot, compare_policy_for_opening

B = dict(opening_name='POS-OPE-0001', company='Test Company', pos_profile='Shop', cashier='cashier@example.com')

class SnapshotTests(unittest.TestCase):
    def make(self, **kwargs):
        return build_opening_policy_snapshot(**B, **kwargs)
    def check(self, snapshot):
        return validate_opening_policy_snapshot(snapshot, **B)
    def test_default(self):
        self.assertTrue(self.check(self.make()).post_unpaid_on_closing)
    def test_deterministic(self):
        self.assertEqual(self.make(), self.make())
    def test_previous_collection_policy(self):
        p = self.make(raw_policy={'allow_previous_period_collections':True})
        self.assertTrue(self.check(p).allow_previous_period_collections)
    def test_invalid_defer_rejected(self):
        with self.assertRaises(PeriodPolicyError): self.make(raw_policy={'post_unpaid_on_closing':False})
    def test_binding_mismatch_denied(self):
        with self.assertRaises(PeriodPolicyError): validate_opening_policy_snapshot(self.make(), **{**B,'cashier':'another@example.com'})
    def test_tamper_denied(self):
        p=self.make(); p['policy']['allow_previous_period_collections']=True
        with self.assertRaises(PeriodPolicyError): self.check(p)
    def test_extra_field_denied(self):
        p=self.make(); p['extra']=1
        with self.assertRaises(PeriodPolicyError): self.check(p)
    def test_policy_key_denied(self):
        p=self.make(); p['policy']['extra']=1
        with self.assertRaises(PeriodPolicyError): self.check(p)
    def test_version_denied(self):
        p=self.make(); p['schema_version']=2
        with self.assertRaises(PeriodPolicyError): self.check(p)
    def test_profile_change(self):
        with self.assertRaises(PeriodPolicyError): validate_opening_policy_snapshot(self.make(), **{**B,'pos_profile':'Other'})
    def test_policy_drift(self):
        d=compare_policy_for_opening(self.make(), **B, current_policy={'allow_previous_period_collections':True})
        self.assertEqual(d.reason,'SETTINGS_CHANGED_AFTER_OPENING')
    def test_unchanged(self):
        self.assertEqual(compare_policy_for_opening(self.make(), **B).reason,'SETTINGS_UNCHANGED')
    def test_input_unmodified(self):
        raw={'allow_previous_period_collections': True}; original=copy.deepcopy(raw)
        self.make(raw_policy=raw); self.assertEqual(raw,original)
    def test_no_persistence_or_payment(self):
        import inspect
        from nozom_pos.api import period_policy_snapshot as module
        src=inspect.getsource(module)
        for prohibited in ('frappe.db.', '.submit(', 'Payment Entry', 'db_set('): self.assertNotIn(prohibited, src)

if __name__ == '__main__': unittest.main()

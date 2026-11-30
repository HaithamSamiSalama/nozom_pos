import unittest
from nozom_pos.config.period_policy_custom_fields import FIELD_SPEC, field_spec, assert_schema_compatible

class PeriodPolicyFieldsTests(unittest.TestCase):
    def test_exact_targets(self):
        self.assertEqual(set(FIELD_SPEC), {'POS Profile','POS Opening Entry'})
    def test_fields_distinct(self):
        names = [(dt,f['fieldname']) for dt,rows in FIELD_SPEC.items() for f in rows]
        self.assertEqual(len(names),len(set(names)))
    def test_stable_defaults(self):
        f = {x['fieldname']:x for x in FIELD_SPEC['POS Profile']}
        self.assertEqual(f['nozom_post_unpaid_on_closing']['default'],'1')
        self.assertEqual(f['nozom_allow_previous_period_collections']['default'],'0')
    def test_snapshot_hidden_readonly(self):
        x = FIELD_SPEC['POS Opening Entry'][0]
        self.assertEqual((x['hidden'],x['read_only'],x['no_copy']),(1,1,1))
    def test_detached_dict(self):
        x=field_spec();x['POS Profile'][0]['label']='CHANGED'
        self.assertNotEqual(field_spec()['POS Profile'][0]['label'],'CHANGED')
    def test_missing_safe(self):
        assert_schema_compatible(lookup=lambda dt,fn:None)
    def test_existing_matching(self):
        def look(dt,fn):
            f=next(x for x in FIELD_SPEC[dt] if x['fieldname']==fn)
            return dict(f)
        assert_schema_compatible(lookup=look)
    def test_existing_mismatch_rejected(self):
        with self.assertRaisesRegex(ValueError,'POLICY_FIELD_CONFLICT'):
            assert_schema_compatible(lookup=lambda dt,fn:{'fieldtype':'Data'})
    def test_no_runtime_payment_api(self):
        import inspect
        from nozom_pos.config import period_policy_custom_fields as m
        txt=inspect.getsource(m)
        self.assertNotIn('Payment Entry',txt)
        self.assertNotIn('frappe.whitelist',txt)

if __name__=='__main__':unittest.main()

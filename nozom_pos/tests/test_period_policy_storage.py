import json
import unittest
from types import SimpleNamespace

from nozom_pos.api.period_policy import PeriodPolicyError
from nozom_pos.api.period_policy_storage import persist_opening_policy, opening_policy_context

class Obj(dict):
    __getattr__ = dict.__getitem__

OPEN = Obj(name='OPEN-1', company='Acme', pos_profile='Shop', user='cashier')

def meta(doctype, field):
    return field == 'nozom_period_policy_snapshot' if doctype == 'POS Opening Entry' else field in {'nozom_post_unpaid_on_closing', 'nozom_allow_previous_period_collections'}

class PeriodPolicyStorageTests(unittest.TestCase):
    def test_default_legacy_no_write(self):
        calls=[]
        result=persist_opening_policy(OPEN, get_profile=lambda name: Obj(nozom_post_unpaid_on_closing=1,nozom_allow_previous_period_collections=0),has_field=lambda d,f:False,write_snapshot=lambda a,b:calls.append(b))
        self.assertFalse(result['stored']);self.assertFalse(calls)

    def test_missing_field_nondefault_denied(self):
        with self.assertRaisesRegex(PeriodPolicyError,'FIELD_MISSING'):
            persist_opening_policy(OPEN,get_profile=lambda n:Obj(nozom_post_unpaid_on_closing=1,nozom_allow_previous_period_collections=1),has_field=lambda d,f: d=='POS Profile',write_snapshot=lambda a,b:None)

    def test_stored_and_read(self):
        writes=[]
        result=persist_opening_policy(OPEN,get_profile=lambda n:Obj(nozom_post_unpaid_on_closing=1,nozom_allow_previous_period_collections=1),has_field=meta,write_snapshot=lambda doc,text:writes.append(text))
        self.assertTrue(result['stored'])
        opening=Obj(OPEN);opening['nozom_period_policy_snapshot']=writes[0]
        context=opening_policy_context(opening,has_field=meta)
        self.assertTrue(context['stored']);self.assertTrue(context['policy']['allow_previous_period_collections'])

    def test_tampering_denied(self):
        writes=[]
        persist_opening_policy(OPEN,get_profile=lambda n:Obj(nozom_post_unpaid_on_closing=1,nozom_allow_previous_period_collections=0),has_field=meta,write_snapshot=lambda d,s:writes.append(s))
        record=json.loads(writes[0]);record['binding']['cashier']='other';opening=Obj(OPEN);opening['nozom_period_policy_snapshot']=json.dumps(record)
        with self.assertRaises(PeriodPolicyError):opening_policy_context(opening,has_field=meta)

    def test_invalid_json_denied(self):
        opening=Obj(OPEN);opening['nozom_period_policy_snapshot']='{broken'
        with self.assertRaisesRegex(PeriodPolicyError,'JSON'):opening_policy_context(opening,has_field=meta)

    def test_old_opening_defaults(self):
        self.assertFalse(opening_policy_context(OPEN,has_field=meta)['stored'])

    def test_no_deferred_posting(self):
        with self.assertRaisesRegex(PeriodPolicyError,'NOT_IMPLEMENTED'):
            persist_opening_policy(OPEN,get_profile=lambda n:Obj(nozom_post_unpaid_on_closing=0,nozom_allow_previous_period_collections=0),has_field=meta,write_snapshot=lambda a,b:None)

    def test_snapshot_not_derived_from_current_settings(self):
        writes=[]
        persist_opening_policy(OPEN,get_profile=lambda n:Obj(nozom_post_unpaid_on_closing=1,nozom_allow_previous_period_collections=1),has_field=meta,write_snapshot=lambda d,s:writes.append(s))
        opening=Obj(OPEN);opening['nozom_period_policy_snapshot']=writes[0]
        self.assertTrue(opening_policy_context(opening,has_field=meta)['policy']['allow_previous_period_collections'])

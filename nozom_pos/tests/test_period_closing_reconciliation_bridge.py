import copy
import unittest
from nozom_pos.api.period_closing_reconciliation_bridge import (
    propose_native_reconciliation, PriorClosingBridgeError,
)

NATIVE = [{'mode_of_payment':'Cash','opening_amount':100,'expected_amount':600,'closing_amount':600}]
PRE = {'ready_for_review':True,'write_authorized':False,'submission_authorized':False,
       'current_period_sales_adjustment':'0','previous_period_collections_total':'150',
       'proposed_reconciliation':[{'mode_of_payment':'Cash','opening_amount':'100',
          'current_period_collections':'500','previous_period_collections':'150',
          'expected_amount':'750','closing_amount':'748','difference':'-2'}]}

class Tests(unittest.TestCase):
    def test_valid_proposal(self):
        o=propose_native_reconciliation(native_rows=NATIVE,verified_preflight=PRE)
        self.assertEqual(o['proposed_payment_reconciliation'][0]['difference'],-2)
        self.assertFalse(o['posting_authorized'])
        self.assertFalse(o['sale_amount_changed'])
    def test_no_mutation(self):
        a,b=copy.deepcopy(NATIVE),copy.deepcopy(PRE)
        propose_native_reconciliation(native_rows=a,verified_preflight=b)
        self.assertEqual(a,NATIVE);self.assertEqual(b,PRE)
    def rejects(self, native=None, pre=None):
        with self.assertRaises(PriorClosingBridgeError):
            propose_native_reconciliation(native_rows=native if native is not None else NATIVE,
                                          verified_preflight=pre if pre is not None else PRE)
    def test_missing_evidence(self): self.rejects(pre={})
    def test_unexpected_authorization(self):
        p=copy.deepcopy(PRE);p['write_authorized']=True;self.rejects(pre=p)
    def test_sales_mutation(self):
        p=copy.deepcopy(PRE);p['current_period_sales_adjustment']='1';self.rejects(pre=p)
    def test_native_total_mismatch(self):
        n=copy.deepcopy(NATIVE);n[0]['expected_amount']=601;self.rejects(native=n)
    def test_duplicate_mode(self): self.rejects(native=NATIVE+NATIVE)
    def test_missing_mode(self):
        p=copy.deepcopy(PRE);p['proposed_reconciliation']=[];self.rejects(pre=p)
    def test_prior_total_mismatch(self):
        p=copy.deepcopy(PRE);p['previous_period_collections_total']='151';self.rejects(pre=p)
    def test_wrong_difference(self):
        p=copy.deepcopy(PRE);p['proposed_reconciliation'][0]['difference']='0';self.rejects(pre=p)
    def test_nonfinite(self):
        p=copy.deepcopy(PRE);p['proposed_reconciliation'][0]['closing_amount']='NaN';self.rejects(pre=p)
    def test_negative(self):
        p=copy.deepcopy(PRE);p['proposed_reconciliation'][0]['closing_amount']='-2';p['proposed_reconciliation'][0]['difference']='-752';self.rejects(pre=p)

if __name__=='__main__': unittest.main()

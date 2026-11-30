import unittest
from nozom_pos.api.period_drawer_plan import build_drawer_plan, money


def fixture():
    payments = [{'mode_of_payment': 'Cash', 'opening_amount': 100, 'sales_amount': 50, 'expected_amount': 150},
                {'mode_of_payment': 'Card', 'opening_amount': 0, 'sales_amount': 25, 'expected_amount': 25}]
    evidence = {'ready_for_closing_reconciliation': True, 'requires_review': False,
                'closing_expected_amount_modified': False, 'current_period_sales_adjustment': '0',
                'prior_period_collections': '30.00', 'current_period_collections': '75.00',
                'by_mode': [{'mode_of_payment': 'Cash', 'prior_period_collections': '20.00'},
                            {'mode_of_payment': 'Card', 'prior_period_collections': '10.00'}]}
    return payments, evidence


class DrawerPlanTests(unittest.TestCase):
    def test_happy_path_totals(self):
        p, e = fixture(); result = build_drawer_plan(payment_rows=p, cashflow=e)
        self.assertTrue(result['ready'])
        self.assertEqual([r['proposed_expected_amount'] for r in result['proposed_payment_reconciliation']], ['170.00', '35.00'])
    def test_does_not_mutate_input(self):
        p, e = fixture(); before = repr((p,e)); build_drawer_plan(payment_rows=p,cashflow=e)
        self.assertEqual(repr((p,e)), before)
    def test_cannot_authorize_write(self):
        p,e=fixture();r=build_drawer_plan(payment_rows=p,cashflow=e)
        self.assertFalse(r['write_authorized']);self.assertFalse(r['closing_expected_amount_modified'])
    def test_prior_not_sales(self):
        p,e=fixture();r=build_drawer_plan(payment_rows=p,cashflow=e)
        self.assertEqual(r['current_period_sales_adjustment'],'0')
    def test_unavailable_blocks(self):
        p,e=fixture();e['ready_for_closing_reconciliation']=False
        self.assertFalse(build_drawer_plan(payment_rows=p,cashflow=e)['ready'])
    def test_review_blocks(self):
        p,e=fixture();e['requires_review']=True
        self.assertFalse(build_drawer_plan(payment_rows=p,cashflow=e)['ready'])
    def test_missing_mode_blocks(self):
        p,e=fixture();p.pop()
        self.assertEqual(build_drawer_plan(payment_rows=p,cashflow=e)['reason'],'CURRENT_TOTAL_MISMATCH')
    def test_missing_prior_only_mode_blocks(self):
        p,e=fixture();e['by_mode'].append({'mode_of_payment':'Wallet','prior_period_collections':'1'});e['prior_period_collections']='31'
        self.assertEqual(build_drawer_plan(payment_rows=p,cashflow=e)['reason'],'PRIOR_MODE_MISSING_FROM_RECONCILIATION')
    def test_mismatch_current_blocks(self):
        p,e=fixture();p[0]['expected_amount']=149
        self.assertEqual(build_drawer_plan(payment_rows=p,cashflow=e)['reason'],'CURRENT_RECONCILIATION_INCONSISTENT')
    def test_mismatch_prior_blocks(self):
        p,e=fixture();e['prior_period_collections']='29'
        self.assertEqual(build_drawer_plan(payment_rows=p,cashflow=e)['reason'],'PRIOR_TOTAL_MISMATCH')
    def test_duplicate_prior_mode(self):
        p,e=fixture();e['by_mode'].append(e['by_mode'][0])
        self.assertEqual(build_drawer_plan(payment_rows=p,cashflow=e)['reason'],'DUPLICATE_PRIOR_MODE')
    def test_negative_prior(self):
        p,e=fixture();e['by_mode'][0]['prior_period_collections']='-1'
        self.assertEqual(build_drawer_plan(payment_rows=p,cashflow=e)['reason'],'NEGATIVE_PRIOR_COLLECTION')
    def test_nonfinite_rejected(self):
        with self.assertRaises(ValueError):money('NaN')
    def test_excess_precision_rejected(self):
        with self.assertRaises(ValueError):money('1.001')
    def test_mutated_evidence_blocks(self):
        p,e=fixture();e['closing_expected_amount_modified']=True
        self.assertEqual(build_drawer_plan(payment_rows=p,cashflow=e)['reason'],'MUTATED_CASHFLOW_EVIDENCE')

if __name__ == '__main__': unittest.main(verbosity=2)

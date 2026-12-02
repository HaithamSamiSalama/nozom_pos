import unittest
from nozom_pos.api.period_drawer_submit_preflight import (explicit_actuals, build_submission_preflight, InvalidActualCounts)

PAYMENTS = [{'mode_of_payment':'Cash','opening_amount':100,'sales_amount':500,'expected_amount':600,'closing_amount':600},
            {'mode_of_payment':'Card','opening_amount':0,'sales_amount':200,'expected_amount':200,'closing_amount':200}]
CASHFLOW = {'ready_for_closing_reconciliation':True,'requires_review':False,
            'closing_expected_amount_modified':False,'current_period_sales_adjustment':'0',
            'current_period_collections':'700','prior_period_collections':'150',
            'by_mode':[{'mode_of_payment':'Cash','prior_period_collections':'150'},
                       {'mode_of_payment':'Card','prior_period_collections':'0'}]}
COUNTS = [{'mode_of_payment':'Cash','closing_amount':'748.00'},
          {'mode_of_payment':'Card','closing_amount':'200.00'}]
class Tests(unittest.TestCase):
    def test_reconciles_prior_without_authorizing(self):
        d=build_submission_preflight(payment_rows=PAYMENTS,cashflow=CASHFLOW,reconciliation_rows=COUNTS,cash_modes=['Cash'])
        self.assertEqual(float(d['expected_total']),950.0)
        self.assertEqual(float(d['difference_total']),-2.0)
        self.assertFalse(d['submission_authorized'])
        self.assertEqual(d['current_period_sales_adjustment'],'0')
    def test_native_closing_amount_required(self):
        import copy
        from nozom_pos.api.period_closing_reconciliation_bridge import PriorClosingBridgeError
        incomplete = copy.deepcopy(PAYMENTS)
        incomplete[0].pop('closing_amount')
        with self.assertRaisesRegex(PriorClosingBridgeError, 'INVALID_AMOUNT'):
            build_submission_preflight(
                payment_rows=incomplete,
                cashflow=CASHFLOW,
                reconciliation_rows=COUNTS,
                cash_modes=['Cash']
            )

    def test_verified_actual_not_native_default(self):
        import copy
        before = copy.deepcopy(PAYMENTS)
        result = build_submission_preflight(
            payment_rows=PAYMENTS,
            cashflow=CASHFLOW,
            reconciliation_rows=COUNTS,
            cash_modes=['Cash']
        )
        rows = result['native_reconciliation_preview']['proposed_payment_reconciliation']
        cash = next(r for r in rows if r['mode_of_payment'] == 'Cash')
        self.assertEqual(cash['opening_amount'], 100.0)
        self.assertEqual(cash['expected_amount'], 750.0)
        self.assertEqual(cash['closing_amount'], 748.0)
        self.assertEqual(cash['difference'], -2.0)
        self.assertFalse(result['submission_authorized'])
        self.assertFalse(result['write_authorized'])
        self.assertFalse(result['native_reconciliation_preview']['posting_authorized'])
        self.assertEqual(before, PAYMENTS)

    def test_missing_counts_rejected(self):
        with self.assertRaises(InvalidActualCounts): explicit_actuals(rows=[],expected_modes=['Cash'])
    def test_missing_mode(self):
        with self.assertRaises(InvalidActualCounts): explicit_actuals(rows=COUNTS[:1],expected_modes=['Cash','Card'])
    def test_duplicate_mode(self):
        with self.assertRaises(InvalidActualCounts): explicit_actuals(rows=COUNTS+COUNTS[:1],expected_modes=['Cash','Card'])
    def test_unknown_mode(self):
        with self.assertRaises(InvalidActualCounts): explicit_actuals(rows=COUNTS,expected_modes=['Cash'])
    def test_bool(self):
        with self.assertRaises(ValueError): explicit_actuals(rows=[{'mode_of_payment':'Cash','closing_amount':True}],expected_modes=['Cash'])
    def test_nonfinite(self):
        with self.assertRaises(ValueError): explicit_actuals(rows=[{'mode_of_payment':'Cash','closing_amount':'NaN'}],expected_modes=['Cash'])
    def test_no_implicit_expected(self):
        with self.assertRaises(InvalidActualCounts): explicit_actuals(rows=[{'mode_of_payment':'Cash'}],expected_modes=['Cash'])
    def test_cash_denom_mismatch(self):
        with self.assertRaises(InvalidActualCounts): explicit_actuals(rows=COUNTS,expected_modes=['Cash','Card'],cash_modes=['Cash'],denomination_total=750)
    def test_cash_denom_match(self):
        self.assertEqual(explicit_actuals(rows=COUNTS,expected_modes=['Cash','Card'],cash_modes=['Cash'],denomination_total=748)['Cash'],'748.00')
    def test_ambiguous_cash_modes(self):
        with self.assertRaises(InvalidActualCounts): explicit_actuals(rows=COUNTS,expected_modes=['Cash','Card'],cash_modes=['Cash','Card'],denomination_total=748)
    def test_unavailable_evidence(self):
        with self.assertRaises(ValueError): build_submission_preflight(payment_rows=PAYMENTS,cashflow={'ready_for_closing_reconciliation':False},reconciliation_rows=COUNTS)
    def test_no_mutation(self):
        import copy
        before=copy.deepcopy(COUNTS)
        explicit_actuals(rows=COUNTS,expected_modes=['Cash','Card'])
        self.assertEqual(before,COUNTS)
if __name__=='__main__': unittest.main()

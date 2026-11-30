import unittest
from nozom_pos.api.period_cashflow_preview import combine_cashflow_preview


class PeriodCashflowPreviewTests(unittest.TestCase):
    def test_separate_previous_receipts(self):
        out = combine_cashflow_preview(
            current_payments=[{'mode_of_payment': 'Cash', 'sales_amount': 100},
                              {'mode_of_payment': 'Card', 'sales_amount': 50}],
            previous={'ready_for_closing': True, 'previous_period_by_mode': {'Cash': '30.00', 'Card': '20.00'},
                      'previous_period_total': '50.00'})
        self.assertEqual(out['receipt_preview_total'], '200.00')
        self.assertEqual(out['current_period_collections'], '150')
        self.assertEqual(out['current_period_sales_adjustment'], '0')
        self.assertFalse(out['closing_expected_amount_modified'])

    def test_failed_evidence_not_counted(self):
        out = combine_cashflow_preview(current_payments=[{'mode_of_payment':'Cash', 'sales_amount': 10}],
            previous={'ready_for_closing': False, 'failures': [{'reason': 'MISSING_PE'}],
                      'previous_period_by_mode': {'Cash': '999'}, 'previous_period_total': '999'})
        self.assertIsNone(out['receipt_preview_total'])
        self.assertTrue(out['requires_review'])

    def test_cross_mode_summed(self):
        out = combine_cashflow_preview(current_payments=[{'mode_of_payment': 'Cash','sales_amount': 3}],
          previous={'ready_for_closing': True,'previous_period_by_mode': {'Card':'5'},'previous_period_total':'5'})
        self.assertEqual(len(out['by_mode']), 2)
        self.assertEqual(out['receipt_preview_total'], '8')

    def test_overstated_prior_total_denied(self):
        with self.assertRaisesRegex(ValueError, 'TOTAL_MISMATCH'):
            combine_cashflow_preview(current_payments=[], previous={
                'ready_for_closing': True, 'previous_period_by_mode': {'Cash': '8'}, 'previous_period_total': '9'})

    def test_negative_prior_denied(self):
        with self.assertRaisesRegex(ValueError, 'NEGATIVE_PRIOR'):
            combine_cashflow_preview(current_payments=[], previous={
                'ready_for_closing': True,'previous_period_by_mode': {'Cash': '-1'},'previous_period_total':'-1'})

    def test_nan_denied(self):
        with self.assertRaisesRegex(ValueError, 'NONFINITE'):
            combine_cashflow_preview(current_payments=[{'mode_of_payment':'Cash','sales_amount':'NaN'}],
                previous={'ready_for_closing':True,'previous_period_by_mode':{},'previous_period_total':0})

    def test_duplicate_mode_denied(self):
        with self.assertRaisesRegex(ValueError,'DUPLICATE'):
            combine_cashflow_preview(current_payments=[{'mode_of_payment':'Cash','sales_amount':1},
                {'mode_of_payment':'Cash','sales_amount':2}],
                previous={'ready_for_closing':True,'previous_period_by_mode':{},'previous_period_total':0})

    def test_empty(self):
        out = combine_cashflow_preview(current_payments=[], previous={
            'ready_for_closing':True,'previous_period_by_mode':{},'previous_period_total':'0'})
        self.assertEqual(out['receipt_preview_total'],'0')

    def test_no_payment_creation(self):
        out = combine_cashflow_preview(current_payments=[], previous={
            'ready_for_closing':True,'previous_period_by_mode':{},'previous_period_total':'0'})
        self.assertFalse(out['accounting_entries_created'])

if __name__ == '__main__': unittest.main()

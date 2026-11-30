import unittest
from copy import deepcopy
from nozom_pos.api.period_drawer_reconciliation import (
    prepare_prior_drawer_reconciliation as calc, ClosingReconciliationError
)


def fixture():
    payments = [
        {'mode_of_payment': 'Cash', 'opening_amount': 100, 'sales_amount': 50, 'expected_amount': 150},
        {'mode_of_payment': 'Card', 'opening_amount': 0, 'sales_amount': 25, 'expected_amount': 25},
    ]
    cashflow = {
        'ready_for_closing_reconciliation': True, 'requires_review': False,
        'closing_expected_amount_modified': False, 'current_period_sales_adjustment': '0',
        'prior_period_collections': '30.00', 'current_period_collections': '75.00',
        'by_mode': [
            {'mode_of_payment': 'Cash', 'prior_period_collections': '20.00'},
            {'mode_of_payment': 'Card', 'prior_period_collections': '10.00'},
        ]
    }
    return payments, cashflow


class Tests(unittest.TestCase):
    def test_totals_and_separation(self):
        p, c = fixture()
        result = calc(payment_rows=p, cashflow=c, actual_closing_amounts={'Cash': '170.00', 'Card': '35.00'})
        self.assertEqual(result['expected_total'], '205.00')
        self.assertEqual(result['difference_total'], '0.00')
        self.assertEqual(result['previous_period_collections_total'], '30.00')
        self.assertEqual(result['current_period_sales_adjustment'], '0')
        self.assertFalse(result['write_authorized'])

    def test_short_cash_drawer_not_auto_corrected(self):
        p, c = fixture()
        result = calc(payment_rows=p, cashflow=c, actual_closing_amounts={'Cash': '168.00', 'Card': '35.00'})
        self.assertEqual(result['difference_total'], '-2.00')
        self.assertEqual(result['proposed_reconciliation'][0]['closing_amount'], '168.00')

    def test_explicit_counts_required(self):
        p, c = fixture()
        with self.assertRaises(ClosingReconciliationError):
            calc(payment_rows=p, cashflow=c, actual_closing_amounts={})

    def test_missing_mode_rejected(self):
        p, c = fixture()
        with self.assertRaisesRegex(ClosingReconciliationError, 'MODE_SET'):
            calc(payment_rows=p, cashflow=c, actual_closing_amounts={'Cash': 170})

    def test_extra_mode_rejected(self):
        p, c = fixture()
        with self.assertRaisesRegex(ClosingReconciliationError, 'MODE_SET'):
            calc(payment_rows=p, cashflow=c, actual_closing_amounts={'Cash':170,'Card':35,'Wallet':1})

    def test_false_counts_rejected(self):
        p, c = fixture()
        with self.assertRaises(ClosingReconciliationError):
            calc(payment_rows=p, cashflow=c, actual_closing_amounts={'Cash':True,'Card':35})

    def test_nan_rejected(self):
        p, c = fixture()
        with self.assertRaises(ValueError):
            calc(payment_rows=p, cashflow=c, actual_closing_amounts={'Cash':'NaN','Card':35})

    def test_ambiguous_prior_rejected(self):
        p, c = fixture(); c['requires_review'] = True
        with self.assertRaises(ClosingReconciliationError):
            calc(payment_rows=p, cashflow=c, actual_closing_amounts={'Cash':170,'Card':35})

    def test_missing_prior_mode_rejected(self):
        p, c = fixture(); c['by_mode'].append({'mode_of_payment':'Wallet','prior_period_collections':'5'}); c['prior_period_collections']='35'
        with self.assertRaises(ClosingReconciliationError):
            calc(payment_rows=p, cashflow=c, actual_closing_amounts={'Cash':170,'Card':35})

    def test_readonly_inputs(self):
        p, c = fixture(); p0=deepcopy(p); c0=deepcopy(c)
        calc(payment_rows=p, cashflow=c, actual_closing_amounts={'Cash':170,'Card':35})
        self.assertEqual(p,p0);self.assertEqual(c,c0)


if __name__=='__main__': unittest.main(verbosity=2)

import unittest
from pathlib import Path
import importlib.util

P = Path(__file__).resolve().parents[1] / 'api/period_collection_reconciliation.py'
spec = importlib.util.spec_from_file_location('reconciliation', P)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def row(**changes):
    v = dict(name='COL-1', request_id='req1', status='Posted', source_pos_invoice='POS-1',
             consolidated_sales_invoice='SI-1', collecting_pos_opening_entry='OPEN-2',
             payment_entry='PE-1', company='Co', customer='Customer',
             mode_of_payment='Cash', amount='30')
    v.update(changes)
    return v


def pe(**changes):
    v = dict(docstatus=1, company='Co', party='Customer', party_type='Customer',
             mode_of_payment='Cash', references=[dict(reference_doctype='Sales Invoice',
                                                       reference_name='SI-1', allocated_amount='30')])
    v.update(changes)
    return v


class ReconciliationTests(unittest.TestCase):
    def calculate(self, rows=None, entries=None):
        return m.reconcile_previous_collections(opening_name='OPEN-2', rows=[row()] if rows is None else rows,
                                                 payment_entries={'PE-1': pe()} if entries is None else entries)

    def test_valid_receipt_separate_from_sales(self):
        s = self.calculate()
        self.assertTrue(s['ready_for_closing'])
        self.assertEqual(s['previous_period_total'], '30')
        self.assertEqual(s['current_period_sales_adjustment'], '0')

    def test_empty(self):
        self.assertEqual(self.calculate(rows=[])['previous_period_total'], '0')

    def test_wrong_opening(self):
        self.assertFalse(self.calculate(rows=[row(collecting_pos_opening_entry='OPEN-1')])['ready_for_closing'])

    def test_duplicate_request(self):
        self.assertFalse(self.calculate(rows=[row(), row(name='COL-2',payment_entry='PE-2')])['ready_for_closing'])

    def test_duplicate_payment_entry(self):
        self.assertFalse(self.calculate(rows=[row(), row(name='COL-2', request_id='req2')])['ready_for_closing'])

    def test_draft_not_counted(self):
        self.assertEqual(self.calculate(rows=[row(status='Pending')])['previous_period_total'], '0')

    def test_reversed_requires_review(self):
        self.assertFalse(self.calculate(rows=[row(status='Reversed')])['ready_for_closing'])

    def test_missing_pe(self):
        self.assertFalse(self.calculate(entries={})['ready_for_closing'])

    def test_draft_pe(self):
        self.assertFalse(self.calculate(entries={'PE-1':pe(docstatus=0)})['ready_for_closing'])

    def test_cross_company(self):
        self.assertFalse(self.calculate(entries={'PE-1':pe(company='Other')})['ready_for_closing'])

    def test_cross_customer(self):
        self.assertFalse(self.calculate(entries={'PE-1':pe(party='Other')})['ready_for_closing'])

    def test_wrong_mode(self):
        self.assertFalse(self.calculate(entries={'PE-1':pe(mode_of_payment='Card')})['ready_for_closing'])

    def test_unrelated_invoice(self):
        self.assertFalse(self.calculate(entries={'PE-1':pe(references=[])})['ready_for_closing'])

    def test_overstated_allocation(self):
        self.assertFalse(self.calculate(rows=[row(amount='31')])['ready_for_closing'])

    def test_negative(self):
        self.assertFalse(self.calculate(rows=[row(amount='-1')])['ready_for_closing'])

    def test_multiple_modes(self):
        rows=[row(), row(name='COL-2',request_id='req2',payment_entry='PE-2',mode_of_payment='Card',amount='10')]
        entries={'PE-1':pe(), 'PE-2':pe(mode_of_payment='Card',references=[dict(reference_doctype='Sales Invoice',reference_name='SI-1',allocated_amount='10')])}
        s=self.calculate(rows,entries)
        self.assertEqual(s['previous_period_total'],'40')
        self.assertEqual(s['previous_period_by_mode'],{'Card':'10','Cash':'30'})

if __name__ == '__main__': unittest.main()

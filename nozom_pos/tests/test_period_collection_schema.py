import json
import unittest
from pathlib import Path

DOC = Path(__file__).resolve().parents[1] / 'doctype' / 'nozom_pos_collection' / 'nozom_pos_collection.json'

class CollectionSchemaTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.doc = json.loads(DOC.read_text())
        cls.fields = {f['fieldname']: f for f in cls.doc['fields']}

    def test_internal_no_role_permissions(self):
        self.assertEqual(self.doc['permissions'], [])
        self.assertEqual(self.doc['custom'], 0)

    def test_request_id_unique(self):
        self.assertEqual(self.fields['request_id']['unique'], 1)

    def test_payment_entry_unique(self):
        self.assertEqual(self.fields['payment_entry']['unique'], 1)

    def test_source_and_accounting_invoice_linked(self):
        self.assertEqual(self.fields['source_pos_invoice']['options'], 'POS Invoice')
        self.assertEqual(self.fields['consolidated_sales_invoice']['options'], 'Sales Invoice')

    def test_collecting_opening_is_required(self):
        self.assertEqual(self.fields['collecting_pos_opening_entry']['reqd'], 1)

    def test_collecting_cashier_is_required(self):
        self.assertEqual(self.fields['collecting_cashier']['reqd'], 1)

    def test_amount_currency_and_mode_required(self):
        for name in ['amount','currency','mode_of_payment']:
            self.assertEqual(self.fields[name]['reqd'], 1)

    def test_reversal_tracking(self):
        self.assertEqual(self.fields['reversed_by']['options'], 'Payment Entry')
        self.assertIn('Reversed', self.fields['status']['options'])

    def test_immutable_fields(self):
        self.assertTrue(all(field.get('read_only') == 1 for field in self.fields.values()))

    def test_no_automatic_submit(self):
        self.assertEqual(self.doc['is_submittable'], 0)

if __name__ == '__main__':
    unittest.main()

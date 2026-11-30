import unittest
from nozom_pos.api.period_closing_collection_guard import closing_collection_verdict, PriorCollectionsNotReconciled


class GuardTests(unittest.TestCase):
    def test_legacy_schema_allowed(self):
        self.assertEqual(closing_collection_verdict(schema_present=False, collection_rows=[])['reason'], 'NO_COLLECTION_SCHEMA')

    def test_empty_ledger_allowed(self):
        self.assertTrue(closing_collection_verdict(schema_present=True, collection_rows=[])['safe'])

    def test_posted_blocked(self):
        with self.assertRaises(PriorCollectionsNotReconciled):
            closing_collection_verdict(schema_present=True, collection_rows=[{'status': 'Posted'}])

    def test_pending_blocked(self):
        with self.assertRaises(PriorCollectionsNotReconciled):
            closing_collection_verdict(schema_present=True, collection_rows=[{'status': 'Pending'}])

    def test_reversed_blocked_until_reconciliation(self):
        with self.assertRaises(PriorCollectionsNotReconciled):
            closing_collection_verdict(schema_present=True, collection_rows=[{'status': 'Reversed'}])

    def test_unknown_status_blocked(self):
        with self.assertRaises(PriorCollectionsNotReconciled):
            closing_collection_verdict(schema_present=True, collection_rows=[{'status': 'Other'}])

    def test_does_not_mutate(self):
        rows = [{'status': 'Posted'}]
        with self.assertRaises(PriorCollectionsNotReconciled):
            closing_collection_verdict(schema_present=True, collection_rows=rows)
        self.assertEqual(rows, [{'status': 'Posted'}])

    def test_does_not_authorize_posting(self):
        import inspect
        from nozom_pos.api import period_closing_collection_guard as m
        source = inspect.getsource(m)
        self.assertNotIn('pe.submit(', source)
        self.assertNotIn('frappe.db.commit(', source)
        self.assertNotIn('ignore_permissions=True', source)


if __name__ == '__main__':
    unittest.main()

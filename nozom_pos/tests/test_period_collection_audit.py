"""Standalone pure-policy tests; runnable outside Frappe by stub injection."""
import unittest
from decimal import Decimal


def source(**kw):
    return dict(docstatus=1, is_return=0, status="Consolidated",
                consolidated_invoice="SI-1", company="C", customer="A",
                outstanding_amount="30.00", **kw)


def si(**kw):
    return dict(docstatus=1, company="C", customer="A",
                outstanding_amount="29.99", **kw)


class CollectionClassificationTests(unittest.TestCase):
    def test_requires_source_balance(self):
        from nozom_pos.api.period_collection_audit import classify_collection
        d = source(); d["outstanding_amount"] = "0"
        self.assertEqual(classify_collection(d, si())["reason"], "NO_SOURCE_OUTSTANDING")

    def test_rejects_customer_mismatch(self):
        from nozom_pos.api.period_collection_audit import classify_collection
        d = si(); d["customer"] = "B"
        self.assertEqual(classify_collection(source(), d)["reason"], "CUSTOMER_MISMATCH")

    def test_rejects_return(self):
        from nozom_pos.api.period_collection_audit import classify_collection
        d = source(); d["is_return"] = 1
        self.assertEqual(classify_collection(d, si())["reason"], "RETURN_INVOICE")

    def test_fantazia_rounding_does_not_authorize_payment(self):
        from nozom_pos.api.period_collection_audit import classify_collection
        r = classify_collection(source(), si())
        self.assertFalse(r["eligible"])
        self.assertEqual(Decimal(r["review_amount"]), Decimal("29.99"))
        self.assertEqual(Decimal(r["rounding_difference"]), Decimal("-0.01"))

    def test_source_allocation_reduces_review_balance(self):
        from nozom_pos.api.period_collection_audit import classify_collection
        d = si(); d["outstanding_amount"] = "20.00"
        r = classify_collection(source(), d, allocated_to_source="10.00")
        self.assertEqual(r["review_amount"], "20.00")
        self.assertFalse(r["eligible"])


if __name__ == "__main__":
    unittest.main()

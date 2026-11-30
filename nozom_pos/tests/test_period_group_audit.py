import unittest
from nozom_pos.api.period_group_audit import summarize_group

SI = dict(name="SI-1", company="Fantazia", customer="Takeaway", docstatus=1,
          grand_total="245.01", paid_amount="236.50", outstanding_amount="8.51")

def row(name, total, paid, due, **kw):
    return dict(name=name, grand_total=total, paid_amount=paid, outstanding_amount=due,
                company="Fantazia", customer="Takeaway", docstatus=1,
                consolidated_invoice="SI-1", is_return=0, **kw)

class GroupAuditTests(unittest.TestCase):
    def test_fantazia_group_01134(self):
        result = summarize_group([row("01134", "8.50", "0", "8.50"),
                                  row("other", "236.50", "236.50", "0")], SI)
        self.assertEqual(result["due_difference"], "0.01")
        self.assertEqual(result["source_unpaid"], [{"name":"01134", "source_due":"8.50"}])
        self.assertFalse(result["safe_to_collect"])
    def test_second_group_and_paid_invoice(self):
        si = {**SI, "grand_total":"293.24", "paid_amount":"263.25", "outstanding_amount":"29.99"}
        result = summarize_group([row("00891", "60", "60", "0"),
                                  row("00894", "30", "0", "30"),
                                  row("others", "203.25", "203.25", "0")], si)
        self.assertEqual(result["due_difference"], "-0.01")
        self.assertEqual([r["name"] for r in result["source_unpaid"]], ["00894"])
    def test_wrong_customer_rejected(self):
        bad = row("x", "3", "0", "3")
        bad["customer"] = "Someone else"
        self.assertEqual(summarize_group([bad], SI)["reason"], "SOURCE_MISMATCH")
    def test_duplicate_rejected(self):
        same = row("x", "3", "0", "3")
        self.assertEqual(summarize_group([same, same], SI)["reason"], "DUPLICATE_OR_MISSING_SOURCES")
    def test_not_submitted(self):
        self.assertEqual(summarize_group([row("x", "3", "0", "3")], {**SI,"docstatus":0})["reason"], "ACCOUNTING_INVOICE_NOT_SUBMITTED")
    def test_empty_group(self):
        self.assertEqual(summarize_group([], SI)["reason"], "NO_SOURCE_INVOICES")
    def test_no_collection_authorization_even_when_totals_match(self):
        si = {**SI, "grand_total":"8.50", "paid_amount":"0", "outstanding_amount":"8.50"}
        self.assertFalse(summarize_group([row("x","8.50","0","8.50")], si)["safe_to_collect"])

if __name__ == "__main__": unittest.main()

import unittest
from nozom_pos.api.period_collection_allocation import preflight_allocation

SI = dict(name='SI-1', company='Test', customer='Walk In', docstatus=1, outstanding_amount=50, is_return=0)
def src(name, due):
    return dict(name=name, consolidated_invoice='SI-1', company='Test', customer='Walk In', docstatus=1, outstanding_amount=due, is_return=0)

class AllocationTests(unittest.TestCase):
    def check(self, source=None, members=None, accounting=None, allocations=(), amount=10):
        return preflight_allocation(source=source or src('P1',20), group_sources=members or [src('P1',20), src('P2',30)], accounting_invoice=accounting or SI, prior_allocations=allocations, requested_amount=amount)
    def test_valid_preview_does_not_authorize(self):
        r=self.check(); self.assertTrue(r['eligible_for_review']); self.assertFalse(r['collection_authorized'])
    def test_past_allocation_deducted(self):
        r=self.check(allocations=[dict(source_pos_invoice='P1',amount=5)], accounting={**SI,'outstanding_amount':45},amount=16)
        self.assertEqual(r['reason'],'EXCEEDS_SOURCE_REMAINING')
    def test_partial_remaining(self):
        r=self.check(allocations=[dict(source_pos_invoice='P1',amount=5)], accounting={**SI,'outstanding_amount':45},amount=15)
        self.assertEqual(r['source_remaining'],'15.00')
    def test_fantazia_one_cent_mismatch_denied(self):
        r=self.check(accounting={**SI,'outstanding_amount':50.01})
        self.assertEqual(r['reason'],'GROUP_BALANCE_MISMATCH')
    def test_duplicate_source_denied(self):
        self.assertEqual(self.check(members=[src('P1',20), src('P1',20)])['reason'],'INVALID_GROUP')
    def test_paid_source_denied(self):
        self.assertEqual(self.check(source=src('P1',0))['reason'],'SOURCE_FULLY_PAID')
    def test_over_accounting_denied(self):
        self.assertEqual(self.check(accounting={**SI,'outstanding_amount':5},amount=10)['reason'],'EXCEEDS_ACCOUNTING_REMAINING')
    def test_cross_party_denied(self):
        self.assertEqual(self.check(source={**src('P1',20),'customer':'Other'})['reason'],'PARTY_MISMATCH')
    def test_unknown_allocation_denied(self):
        self.assertEqual(self.check(allocations=[dict(source_pos_invoice='Unlinked',amount=1)])['reason'],'UNKNOWN_ALLOCATION_SOURCE')
    def test_negative_reversal_denied(self):
        self.assertEqual(self.check(allocations=[dict(source_pos_invoice='P1',amount=-1)])['reason'],'REVERSAL_REQUIRES_RECONCILIATION')
    def test_over_source_denied(self):
        self.assertEqual(self.check(amount=21)['reason'],'EXCEEDS_SOURCE_REMAINING')
    def test_returns_denied(self):
        self.assertEqual(self.check(source={**src('P1',20),'is_return':1})['reason'],'RETURN_NOT_SUPPORTED')

if __name__=='__main__': unittest.main()

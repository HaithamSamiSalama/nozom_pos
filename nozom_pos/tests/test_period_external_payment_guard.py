import unittest
from nozom_pos.api.period_external_payment_guard import validate_payment_evidence

SI='SI-1'
def row(status='Posted', payment_entry='PE-1', amount=10):
    return dict(status=status, payment_entry=payment_entry, amount=amount, company='C', customer='X')
def ref(name='PE-1', amount=10):
    return dict(parent=name, parenttype='Payment Entry', reference_doctype='Sales Invoice',reference_name=SI, allocated_amount=amount)
def pe(status=1):
    return dict(docstatus=status, payment_type='Receive', company='C', party='X')
def check(ledger=None, refs=None, payments=None):
    return validate_payment_evidence(sales_invoice=SI,
      ledger_rows=[row()] if ledger is None else ledger,
      payment_refs=[ref()] if refs is None else refs,
      payments={'PE-1': pe()} if payments is None else payments)

class ExternalPaymentGuardTests(unittest.TestCase):
    def test_no_existing_payment(self):
        self.assertTrue(check([],[],{}))
    def test_known_payment(self):
        self.assertTrue(check())
    def test_external_submitted_payment_denied(self):
        with self.assertRaisesRegex(ValueError,'EXTERNAL_PAYMENT'):
            check(refs=[ref(),ref('PE-2')],payments={'PE-1':pe(),'PE-2':pe()})
    def test_cancelled_external_ignored(self):
        self.assertTrue(check(refs=[ref(),ref('PE-2')],payments={'PE-1':pe(),'PE-2':pe(2)}))
    def test_missing_payment_denied(self):
        with self.assertRaisesRegex(ValueError,'LEDGER_PAYMENT_NOT_SUBMITTED'):
            check(payments={})
    def test_draft_ledger_payment_denied(self):
        with self.assertRaisesRegex(ValueError,'LEDGER_PAYMENT_NOT_SUBMITTED'):
            check(payments={'PE-1':pe(0)})
    def test_mismatch_denied(self):
        with self.assertRaisesRegex(ValueError,'LEDGER_ALLOCATION_MISMATCH'):
            check(refs=[ref(amount=9)])
    def test_duplicate_ledger_denied(self):
        with self.assertRaisesRegex(ValueError,'DUPLICATE_OR_MISSING_LEDGER_PAYMENT'):
            check(ledger=[row(),row()])
    def test_missing_reference_denied(self):
        with self.assertRaisesRegex(ValueError,'LEDGER_PAYMENT_REFERENCE_MISSING'):
            check(refs=[])
    def test_wrong_party_denied(self):
        with self.assertRaisesRegex(ValueError,'LEDGER_PAYMENT_PARTY_MISMATCH'):
            check(payments={'PE-1':dict(pe(),party='Y')})
    def test_nonposted_record_denied(self):
        with self.assertRaisesRegex(ValueError,'UNRECONCILED_COLLECTION_RECORD'):
            check(ledger=[row('Reversed')])
    def test_duplicate_reference_denied(self):
        with self.assertRaisesRegex(ValueError,'MULTIPLE_REFERENCES_FOR_PAYMENT'):
            check(refs=[ref(),ref()])
    def test_unresolved_reference_denied(self):
        with self.assertRaisesRegex(ValueError,'PAYMENT_REFERENCE_UNRESOLVED'):
            check(ledger=[],refs=[ref()],payments={})

if __name__ == '__main__': unittest.main()

"""Fail-closed reconciliation of submitted Sales Invoice Payment Entries.

Pure validation helper; does not mutate records or authorize collections.
Existing allocations must have an active, exactly matching accounting payment.
Any submitted, externally created payment requires manual reconciliation.
"""
from __future__ import annotations
from .period_collection_allocation import money


def validate_payment_evidence(*, sales_invoice, ledger_rows, payment_refs, payments, precision=2):
    """Payment refs: Payment Entry Reference rows linked to one Sales Invoice.

    payments: mapping of Payment Entry name -> authoritative payment metadata.
    ledger_rows: NOZOM POS Collection rows for the consolidated Sales Invoice.
    """
    posted = {}
    for row in ledger_rows:
        if row.get('status') != 'Posted':
            raise ValueError('UNRECONCILED_COLLECTION_RECORD')
        name = row.get('payment_entry')
        if not name or name in posted:
            raise ValueError('DUPLICATE_OR_MISSING_LEDGER_PAYMENT')
        posted[name] = row

    refs = {}
    for ref in payment_refs:
        pe_name = ref.get('parent')
        if not pe_name or ref.get('parenttype') != 'Payment Entry':
            raise ValueError('INVALID_PAYMENT_REFERENCE')
        if (ref.get('reference_doctype') != 'Sales Invoice'
                or ref.get('reference_name') != sales_invoice):
            raise ValueError('WRONG_PAYMENT_REFERENCE')
        if pe_name in refs:
            raise ValueError('MULTIPLE_REFERENCES_FOR_PAYMENT')
        refs[pe_name] = ref

    for name, row in posted.items():
        pe = payments.get(name)
        if not pe or int(pe.get('docstatus') or 0) != 1:
            raise ValueError('LEDGER_PAYMENT_NOT_SUBMITTED')
        ref = refs.get(name)
        if not ref:
            raise ValueError('LEDGER_PAYMENT_REFERENCE_MISSING')
        if money(ref.get('allocated_amount'), precision) != money(row.get('amount'), precision):
            raise ValueError('LEDGER_ALLOCATION_MISMATCH')
        if pe.get('payment_type') != 'Receive':
            raise ValueError('LEDGER_PAYMENT_NOT_RECEIPT')
        if pe.get('company') != row.get('company') or pe.get('party') != row.get('customer'):
            raise ValueError('LEDGER_PAYMENT_PARTY_MISMATCH')

    for name, ref in refs.items():
        pe = payments.get(name)
        if not pe:
            raise ValueError('PAYMENT_REFERENCE_UNRESOLVED')
        if int(pe.get('docstatus') or 0) == 1 and name not in posted:
            raise ValueError('EXTERNAL_PAYMENT_REQUIRES_RECONCILIATION')
    return True

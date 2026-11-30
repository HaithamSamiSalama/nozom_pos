"""Read-only reconciliation for prior-period collections in a POS opening.

Does not modify ERPNext closing/payment workflows. Collection ledger records are
counted only when matched to a submitted Payment Entry, and exposed separately
from revenue. Designed to fail closed on ambiguous ledger evidence.
"""
from __future__ import annotations
from decimal import Decimal, InvalidOperation


def _amount(value):
    try:
        result = Decimal(str(value if value is not None else 0))
    except (InvalidOperation, TypeError, ValueError):
        raise ValueError('INVALID_AMOUNT')
    if not result.is_finite():
        raise ValueError('NONFINITE_AMOUNT')
    return result


def reconcile_previous_collections(*, opening_name, rows, payment_entries):
    """Pure reconciliation; never treats ledger rows as sales.

    `payment_entries`: dict keyed by name, each containing docstatus, paid_to,
    mode_of_payment, company, and references; caller must load/authorize these.
    """
    failures = []
    seen_req, seen_pe = set(), set()
    by_mode = {}
    receipts = []
    for row in rows:
        name = row.get('name', '<unknown>')
        req = row.get('request_id')
        pe_name = row.get('payment_entry')
        if row.get('collecting_pos_opening_entry') != opening_name:
            failures.append((name, 'WRONG_OPENING'))
            continue
        if not req or req in seen_req or not pe_name or pe_name in seen_pe:
            failures.append((name, 'DUPLICATE_OR_MISSING_IDENTIFIER'))
            continue
        seen_req.add(req)
        seen_pe.add(pe_name)
        if row.get('status') == 'Reversed':
            # Reversed receipts require separate negative/correction movements.
            failures.append((name, 'REVERSAL_REQUIRES_RECONCILIATION'))
            continue
        if row.get('status') != 'Posted':
            # Pending/unknown receipts must never disappear from reconciliation.
            failures.append((name, 'UNSETTLED_COLLECTION_STATUS'))
            continue
        pe = payment_entries.get(pe_name)
        if not pe or int(pe.get('docstatus') or 0) != 1:
            failures.append((name, 'PAYMENT_ENTRY_NOT_SUBMITTED'))
            continue
        try:
            amount = _amount(row.get('amount'))
            if amount <= 0:
                raise ValueError('NON_POSITIVE_AMOUNT')
            if (pe.get('payment_type') != 'Receive' or pe.get('company') != row.get('company')
                    or pe.get('party') != row.get('customer') or pe.get('party_type') != 'Customer'
                    or pe.get('mode_of_payment') != row.get('mode_of_payment')):
                raise ValueError('PAYMENT_PARTY_OR_MODE_MISMATCH')
            # One collection must represent the entire, settled receipt. Never
            # count a partially allocated or multi-invoice Payment Entry as a
            # smaller POS collection.
            for key in ('paid_amount', 'received_amount'):
                if pe.get(key) is None or _amount(pe.get(key)) != amount:
                    raise ValueError('PAYMENT_SETTLEMENT_AMOUNT_MISMATCH')
            for key in ('unallocated_amount', 'difference_amount'):
                if pe.get(key) is None or _amount(pe.get(key)) != 0:
                    raise ValueError('PAYMENT_UNSETTLED_BALANCE')
            if pe.get('deductions'):
                raise ValueError('PAYMENT_DEDUCTIONS_NOT_SUPPORTED')
            refs = pe.get('references') or []
            matched = [r for r in refs if r.get('reference_doctype') == 'Sales Invoice'
                       and r.get('reference_name') == row.get('consolidated_sales_invoice')]
            if len(matched) != 1 or _amount(matched[0].get('allocated_amount')) != amount:
                raise ValueError('ALLOCATION_MISMATCH')
            if any(r is not matched[0] and _amount(r.get('allocated_amount')) != 0
                   for r in refs):
                raise ValueError('UNEXPECTED_ADDITIONAL_ALLOCATION')
            # inspect_opening_collections enriches each PE with a trusted
            # payment-mode receiving account. Pure callers can omit it; in
            # that case this is review-only evidence, never authorization.
            account = pe.get('_nozom_expected_paid_to')
            if account is not None and pe.get('paid_to') != account:
                raise ValueError('PAYMENT_RECEIVING_ACCOUNT_MISMATCH')
            # Stage71: the other leg must actually clear the receivable
            # belonging to the consolidated Sales Invoice. A Payment Entry
            # allocated to the right SI but posted against a different party
            # account is not valid drawer evidence.
            receivable = pe.get('_nozom_expected_paid_from')
            if receivable is not None and pe.get('paid_from') != receivable:
                raise ValueError('PAYMENT_RECEIVABLE_ACCOUNT_MISMATCH')
        except (ValueError, InvalidOperation, TypeError) as exc:
            failures.append((name, str(exc) if str(exc) else 'INVALID_PAYMENT_EVIDENCE'))
            continue
        mode = row.get('mode_of_payment')
        by_mode[mode] = by_mode.get(mode, Decimal('0')) + amount
        receipts.append({'collection': name, 'source_pos_invoice': row.get('source_pos_invoice'),
                         'payment_entry': pe_name, 'mode_of_payment': mode, 'amount': str(amount)})
    return {'ready_for_closing': not failures,
            'failures': [{'collection': n, 'reason': reason} for n, reason in failures],
            'previous_period_receipts': receipts,
            'previous_period_total': str(sum(by_mode.values(), Decimal('0'))),
            'previous_period_by_mode': {key: str(value) for key, value in sorted(by_mode.items())},
            'current_period_sales_adjustment': '0'}


def inspect_opening_collections(pos_opening_entry):
    """Server-side read-only preview; no whitelisting/payment authorization."""
    import frappe
    opening = frappe.get_doc('POS Opening Entry', pos_opening_entry)
    if not frappe.has_permission('POS Opening Entry', 'read', doc=opening):
        frappe.throw('Not permitted to inspect POS opening', frappe.PermissionError)
    if not frappe.db.exists('DocType', 'NOZOM POS Collection'):
        return {'ready_for_closing': False, 'reason': 'COLLECTION_SCHEMA_NOT_MIGRATED'}
    records = frappe.get_all('NOZOM POS Collection',
                             filters={'collecting_pos_opening_entry': pos_opening_entry},
                             fields=['*'], limit_page_length=0)
    entries = {}
    invoice_accounts = {}
    for r in records:
        pe_name = r.get('payment_entry')
        if not pe_name or pe_name in entries:
            continue
        pe = frappe.get_doc('Payment Entry', pe_name)
        if not frappe.has_permission('Payment Entry', 'read', doc=pe):
            frappe.throw('Not permitted to inspect collection payment', frappe.PermissionError)
        # Verify the actual bank/cash account against the configured payment mode.
        # A genuine submitted receipt to another account must never inflate
        # the cashier's expected drawer balance.
        from erpnext.accounts.doctype.sales_invoice.sales_invoice import get_bank_cash_account
        expected = get_bank_cash_account(r.get('mode_of_payment'), r.get('company'))
        expected_account = expected.get('account') if expected else None
        if not expected_account:
            raise ValueError('MISSING_MODE_RECEIVING_ACCOUNT')
        si_name = r.get('consolidated_sales_invoice')
        if not si_name:
            raise ValueError('MISSING_COLLECTION_ACCOUNTING_INVOICE')
        if si_name not in invoice_accounts:
            si = frappe.get_doc('Sales Invoice', si_name)
            if not frappe.has_permission('Sales Invoice', 'read', doc=si):
                frappe.throw('Not permitted to inspect accounting invoice', frappe.PermissionError)
            if (int(si.get('docstatus') or 0) != 1
                    or si.get('company') != r.get('company')
                    or si.get('customer') != r.get('customer')
                    or not si.get('debit_to')):
                raise ValueError('COLLECTION_ACCOUNTING_INVOICE_MISMATCH')
            invoice_accounts[si_name] = si.get('debit_to')
        pe_data = pe.as_dict()
        pe_data['_nozom_expected_paid_to'] = expected_account
        pe_data['_nozom_expected_paid_from'] = invoice_accounts[si_name]
        entries[pe_name] = pe_data
    return reconcile_previous_collections(opening_name=pos_opening_entry,
                                          rows=records, payment_entries=entries)

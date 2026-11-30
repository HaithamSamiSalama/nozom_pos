"""Read-only separation of sale-period receipts and earlier-period receipts.

Not an ERPNext closing reconciliation writer. Never books payments, modifies
POS Closing Entry, or alters the accounting recognition date of a sale.
"""
from __future__ import annotations

from decimal import Decimal, InvalidOperation


def _money(value):
    try:
        value = Decimal(str(0 if value is None else value))
    except (InvalidOperation, TypeError, ValueError) as exc:
        raise ValueError('INVALID_CASHFLOW_AMOUNT') from exc
    if not value.is_finite():
        raise ValueError('NONFINITE_CASHFLOW_AMOUNT')
    return value


def combine_cashflow_preview(*, current_payments, previous):
    """Merge *display* summaries without modifying ERPNext closing figures.

    previous is the verified result from reconcile_previous_collections().
    A failed reconciliation is flagged and its totals are *not* reported as
    verified receipts. This function does not change the closing's expected.
    """
    if not isinstance(previous, dict):
        raise ValueError('MISSING_PRIOR_COLLECTION_EVIDENCE')
    verified = bool(previous.get('ready_for_closing'))
    current = {}
    for row in current_payments:
        mode = row.get('mode_of_payment')
        if not mode or mode in current:
            raise ValueError('DUPLICATE_OR_MISSING_CURRENT_MODE')
        sales_amt = _money(row.get('sales_amount'))
        if sales_amt < 0:
            raise ValueError('NEGATIVE_CURRENT_COLLECTION')
        current[mode] = sales_amt
    current_total = sum(current.values(), Decimal('0'))
    prior = {}
    if verified:
        for mode, value in (previous.get('previous_period_by_mode') or {}).items():
            if not mode or mode in prior:
                raise ValueError('DUPLICATE_OR_MISSING_PRIOR_MODE')
            amt = _money(value)
            if amt < 0:
                raise ValueError('NEGATIVE_PRIOR_COLLECTION')
            prior[mode] = amt
        prior_total = sum(prior.values(), Decimal('0'))
        if prior_total != _money(previous.get('previous_period_total')):
            raise ValueError('PRIOR_COLLECTION_TOTAL_MISMATCH')
    else:
        prior_total = None
    all_modes = sorted(set(current) | set(prior))
    return {
        'ready_for_closing_reconciliation': verified,
        'requires_review': not verified,
        'failures': list(previous.get('failures') or []),
        'current_period_collections': str(current_total),
        'prior_period_collections': str(prior_total) if verified else None,
        'receipt_preview_total': str(current_total + prior_total) if verified else None,
        'by_mode': [
            {'mode_of_payment': mode,
             'current_period_collections': str(current.get(mode, Decimal('0'))),
             'prior_period_collections': str(prior.get(mode, Decimal('0'))) if verified else None,
             'preview_total': str(current.get(mode, Decimal('0')) + prior.get(mode, Decimal('0'))) if verified else None}
            for mode in all_modes
        ],
        'current_period_sales_adjustment': '0',
        'closing_expected_amount_modified': False,
        'accounting_entries_created': False,
    }


def get_prior_period_preview(*, opening_name, payment_rows):
    """Read-only server adapter called by the closing preview if schema exists.

    Missing schema is expected until a *separate* tested migration is done.
    On missing schema, return explicit unavailable state (no receipts assumed).
    """
    import frappe
    if not frappe.db.exists('DocType', 'NOZOM POS Collection'):
        return {
            'ready_for_closing_reconciliation': False,
            'requires_review': False,
            'reason': 'COLLECTION_SCHEMA_NOT_MIGRATED',
            'current_period_collections': str(sum((_money(r.get('sales_amount')) for r in payment_rows), Decimal('0'))),
            'prior_period_collections': None,
            'receipt_preview_total': None,
            'by_mode': [],
            'current_period_sales_adjustment': '0',
            'closing_expected_amount_modified': False,
            'accounting_entries_created': False,
        }
    from .period_collection_reconciliation import inspect_opening_collections
    evidence = inspect_opening_collections(opening_name)
    return combine_cashflow_preview(current_payments=payment_rows, previous=evidence)

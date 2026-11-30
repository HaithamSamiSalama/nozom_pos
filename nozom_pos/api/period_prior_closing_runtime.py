"""Opt-in prior-receipt closing runtime, fail-closed for direct ERPNext submits.

The native closing is kept as a draft until its reconciliation matches an
independently calculated, authoritative ledger plan; then ERPNext submits it.
No sales/tax/invoice row is changed by this module.
"""
from __future__ import annotations
from decimal import Decimal


def amount(value):
    if value is None or isinstance(value, bool):
        raise ValueError('MISSING_AMOUNT')
    n = Decimal(str(value))
    if not n.is_finite() or n.as_tuple().exponent < -2:
        raise ValueError('INVALID_AMOUNT')
    return n


def strict_match_native_rows(doc, proposed):
    actual = doc.get('payment_reconciliation') or []
    if not isinstance(proposed, list) or len(actual) != len(proposed) or not proposed:
        raise ValueError('CLOSING_ROW_COUNT_MISMATCH')
    expected = {}
    for row in proposed:
        mode = row.get('mode_of_payment')
        if not isinstance(mode, str) or not mode or mode in expected:
            raise ValueError('DUPLICATE_PROPOSED_PAYMENT_MODE')
        expected[mode] = row
    seen = set()
    for row in actual:
        mode = row.get('mode_of_payment')
        if mode not in expected or mode in seen:
            raise ValueError('CLOSING_MODE_MISMATCH')
        seen.add(mode)
        for key in ('opening_amount', 'expected_amount', 'closing_amount', 'difference'):
            if amount(row.get(key)) != amount(expected[mode].get(key)):
                raise ValueError('CLOSING_RECONCILIATION_CHANGED:' + key)
    if seen != set(expected):
        raise ValueError('CLOSING_MODE_SET_MISMATCH')


def validated_closing_plan(opening_name, payment_reconciliation, cash_denominations):
    import frappe
    if (frappe.conf.get('nozom_pos_prior_collections_enabled') is not True
            or frappe.conf.get('nozom_pos_prior_closing_enabled') is not True):
        raise ValueError('PILOT_CLOSING_NOT_ENABLED')
    from nozom_pos.api.period_drawer_submit_preflight import get_closing_reconciliation_preflight
    from nozom_pos.api.period_collection_reconciliation import inspect_opening_collections
    rec = inspect_opening_collections(opening_name)
    if not rec.get('ready_for_closing') or not rec.get('previous_period_receipts'):
        raise ValueError('PRIOR_RECEIPT_LEDGER_NOT_VERIFIED')
    plan = get_closing_reconciliation_preflight(
        opening_name, payment_reconciliation,
        cash_denominations=cash_denominations,
    )
    if (plan.get('ready_for_review') is not True
            or plan.get('write_authorized') is not False
            or plan.get('submission_authorized') is not False
            or str(plan.get('current_period_sales_adjustment')) != '0'):
        raise ValueError('INVALID_CLOSING_PREFLIGHT')
    bridge = plan.get('native_reconciliation_preview') or {}
    if bridge.get('sale_amount_changed') is not False or bridge.get('posting_authorized') is not False:
        raise ValueError('UNSAFE_CLOSING_BRIDGE')
    if amount(rec['previous_period_total']) != amount(plan['previous_period_collections_total']):
        raise ValueError('PRIOR_LEDGER_TOTAL_CHANGED')
    return bridge['proposed_payment_reconciliation']


def verify_native_submit(doc, context):
    """Called only from the existing native before_submit hook.

    A direct native ERPNext submission has no trusted context, and is denied.
    Re-check the ledger and user-entered counts after any earlier draft commit.
    """
    if not isinstance(context, dict):
        raise ValueError('PRIOR_CLOSING_CONTEXT_MISSING')
    if context.get('closing') != doc.name or context.get('opening') != doc.pos_opening_entry:
        raise ValueError('PRIOR_CLOSING_CONTEXT_MISMATCH')
    fresh = validated_closing_plan(
        context['opening'], context['payment_reconciliation'],
        context['cash_denominations'],
    )
    strict_match_native_rows(doc, fresh)
    return True

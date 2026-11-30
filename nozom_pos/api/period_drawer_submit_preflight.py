"""Read-only server preflight for prior-period drawer reconciliation.

Does not create/modify POS Closing Entry or authorize posting. This endpoint
intentionally does not replace the existing submit-only collection guard.
"""
from __future__ import annotations

from decimal import Decimal

from nozom_pos.api.period_drawer_plan import money
from nozom_pos.api.period_drawer_reconciliation import prepare_prior_drawer_reconciliation


class InvalidActualCounts(ValueError):
    pass


def explicit_actuals(*, rows, expected_modes, cash_modes=(), denomination_total=None, precision=2):
    """Accept only complete, independently entered closing counts.

    Denomination total is a consistency check and cannot silently replace an
    explicitly entered actual. Does not mutate input records.
    """
    if not isinstance(rows, list) or not rows:
        raise InvalidActualCounts('EXPLICIT_RECONCILIATION_ROWS_REQUIRED')
    modes = set(expected_modes)
    if not modes or len(modes) != len(expected_modes):
        raise InvalidActualCounts('INVALID_EXPECTED_MODES')
    result = {}
    for row in rows:
        if not isinstance(row, dict):
            raise InvalidActualCounts('INVALID_RECONCILIATION_ROW')
        mode = row.get('mode_of_payment')
        if not isinstance(mode, str) or not mode or mode not in modes or mode in result:
            raise InvalidActualCounts('DUPLICATE_OR_UNKNOWN_MODE')
        if 'closing_amount' not in row or row['closing_amount'] is None:
            raise InvalidActualCounts('MISSING_EXPLICIT_ACTUAL')
        actual = money(row['closing_amount'], precision=precision)
        if actual < 0:
            raise InvalidActualCounts('NEGATIVE_ACTUAL')
        result[mode] = str(actual)
    if set(result) != modes:
        raise InvalidActualCounts('MISSING_ACTUAL_MODES')
    cash_modes = tuple(cash_modes)
    if denomination_total is not None:
        if len(cash_modes) != 1:
            raise InvalidActualCounts('AMBIGUOUS_CASH_DENOMINATION_ALLOCATION')
        cash_mode = cash_modes[0]
        if cash_mode not in result or money(result[cash_mode], precision=precision) != money(denomination_total, precision=precision):
            raise InvalidActualCounts('CASH_COUNT_DENOMINATION_MISMATCH')
    return result


def build_submission_preflight(*, payment_rows, cashflow, reconciliation_rows, cash_modes=(), denomination_total=None, precision=2):
    """Read-only composite: strict actuals + Stage18 verified receipt plan."""
    modes = [r['mode_of_payment'] for r in payment_rows]
    actual = explicit_actuals(rows=reconciliation_rows, expected_modes=modes,
                              cash_modes=cash_modes, denomination_total=denomination_total,
                              precision=precision)
    result = prepare_prior_drawer_reconciliation(
        payment_rows=payment_rows, cashflow=cashflow,
        actual_closing_amounts=actual, precision=precision,
    )
    if result.get('write_authorized') is not False:
        raise InvalidActualCounts('UNEXPECTED_WRITE_AUTHORIZATION')
    result['submission_authorized'] = False
    result['existing_submit_guard_retained'] = True
    # Stage 23: verify the native ERPNext reconciliation row shape and sums.
    # This is still a proposal; NEVER persist it or bypass the closing guard.
    from nozom_pos.api.period_closing_reconciliation_bridge import propose_native_reconciliation
    bridge = propose_native_reconciliation(native_rows=payment_rows, verified_preflight=result)
    if bridge.get('posting_authorized') is not False or bridge.get('sale_amount_changed') is not False:
        raise InvalidActualCounts('UNSAFE_RECONCILIATION_BRIDGE')
    result['native_reconciliation_preview'] = bridge
    return result


# Intentionally a separate endpoint: existing submit_closing_entry stays blocked
# for all prior collection ledger records until transactional ERPNext integration.
def get_closing_reconciliation_preflight(pos_opening_entry, payment_reconciliation, cash_denominations=None):
    import frappe
    from nozom_pos.api.closing import get_closing_preview

    frappe.has_permission('POS Closing Entry', 'create', throw=True)
    if isinstance(payment_reconciliation, str):
        payment_reconciliation = frappe.parse_json(payment_reconciliation)
    preview = get_closing_preview(pos_opening_entry)
    # Independently supplied cashier denominations must agree with the explicit
    # cash closing amount. Never silently replace an entered actual.
    denomination_total = None
    if cash_denominations not in (None, '', []):
        from nozom_pos.api.closing import _normalize_denoms
        _rows, total, provided = _normalize_denoms(cash_denominations)
        if not provided:
            raise InvalidActualCounts('INVALID_CASH_DENOMINATIONS')
        denomination_total = str(money(total))
    # Closing preview already reads the ledger and provides reconciled evidence.
    return build_submission_preflight(
        payment_rows=preview['payments'],
        cashflow=preview['prior_period_cashflow'],
        reconciliation_rows=payment_reconciliation,
        cash_modes=preview['cash']['modes'],
        denomination_total=denomination_total,
    )

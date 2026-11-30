"""Stage 18: fail-closed prior-collection reconciliation of actual drawer counts.

Pure function, produces a proposed reconciliation. No ERPNext document writes,
no GL entries, and does not authorize POS Closing Entry submission. The caller
must separately validate durable receipts and session permissions.
"""
from __future__ import annotations

from decimal import Decimal

from nozom_pos.api.period_drawer_plan import build_drawer_plan, money


class ClosingReconciliationError(ValueError):
    pass


def prepare_prior_drawer_reconciliation(*, payment_rows, cashflow, actual_closing_amounts, precision=2):
    """Reconcile verified prior receipts against independently counted actuals.

    The *caller* supplies explicit actual counts for every mode, never assumed
    from expected amounts. This is NOT an API or authorization to post/close.
    """
    plan = build_drawer_plan(payment_rows=payment_rows, cashflow=cashflow, precision=precision)
    if plan.get('ready') is not True:
        raise ClosingReconciliationError(plan.get('reason') or 'DRAWER_PLAN_NOT_READY')
    proposals = plan.get('proposed_payment_reconciliation')
    if not isinstance(proposals, list) or not proposals:
        raise ClosingReconciliationError('MISSING_RECONCILIATION_MODES')
    if not isinstance(actual_closing_amounts, dict):
        raise ClosingReconciliationError('ACTUAL_COUNTS_REQUIRED')
    expected_modes = {p['mode_of_payment'] for p in proposals}
    if len(expected_modes) != len(proposals) or set(actual_closing_amounts) != expected_modes:
        raise ClosingReconciliationError('ACTUAL_MODE_SET_MISMATCH')
    output = []
    total_expected = total_actual = total_prior = Decimal('0')
    for row in proposals:
        mode = row['mode_of_payment']
        if actual_closing_amounts[mode] is None or isinstance(actual_closing_amounts[mode], bool):
            raise ClosingReconciliationError('ACTUAL_COUNT_NOT_EXPLICIT')
        actual = money(actual_closing_amounts[mode], precision=precision)
        expected = money(row['proposed_expected_amount'], precision=precision)
        prior = money(row['prior_period_collections'], precision=precision)
        old = money(row['current_expected_amount'], precision=precision)
        if actual < 0 or expected < 0 or prior < 0 or expected != old + prior:
            raise ClosingReconciliationError('INVALID_RECONCILIATION_AMOUNT')
        output.append({
            'mode_of_payment': mode,
            'opening_amount': row['opening_amount'],
            'current_period_collections': row['current_period_collections'],
            'previous_period_collections': str(prior),
            'expected_amount': str(expected),
            'closing_amount': str(actual),
            'difference': str(actual - expected),
        })
        total_expected += expected
        total_actual += actual
        total_prior += prior
    return {
        'ready_for_review': True,
        'write_authorized': False,
        'requires_separate_erpnext_integration_test': True,
        'current_period_sales_adjustment': '0',
        'expected_total': str(total_expected),
        'actual_total': str(total_actual),
        'difference_total': str(total_actual - total_expected),
        'previous_period_collections_total': str(total_prior),
        'proposed_reconciliation': output,
    }

"""Stage 10: fail-closed, read-only expected drawer reconciliation proposal.

This module NEVER writes POS Closing Entry or creates payment documents.
"""
from __future__ import annotations

from decimal import Decimal, InvalidOperation


def money(raw, *, precision=2):
    if isinstance(raw, bool) or precision not in (2, 3):
        raise ValueError('INVALID_AMOUNT_OR_PRECISION')
    try:
        value = Decimal(str(raw))
    except (InvalidOperation, TypeError, ValueError):
        raise ValueError('INVALID_AMOUNT') from None
    if not value.is_finite() or value != value.quantize(Decimal('1').scaleb(-precision)):
        raise ValueError('NONFINITE_OR_EXCESS_PRECISION')
    return value


def build_drawer_plan(*, payment_rows, cashflow, precision=2):
    """Build a proposal only; no mutation of input and no authority to submit it.

    A review/unavailable cashflow results in a blocked plan. Missing prior
    payment modes are explicitly marked as requiring an accounting setup review.
    """
    blocked = {
        'ready': False, 'write_authorized': False,
        'closing_expected_amount_modified': False,
        'current_period_sales_adjustment': '0',
        'proposed_payment_reconciliation': None,
    }
    if not isinstance(cashflow, dict) or cashflow.get('ready_for_closing_reconciliation') is not True or cashflow.get('requires_review'):
        return {**blocked, 'reason': 'PRIOR_COLLECTION_EVIDENCE_UNAVAILABLE'}
    if cashflow.get('closing_expected_amount_modified') is not False or str(cashflow.get('current_period_sales_adjustment')) != '0':
        return {**blocked, 'reason': 'MUTATED_CASHFLOW_EVIDENCE'}

    rows = {}
    for r in payment_rows:
        mode = r.get('mode_of_payment')
        if not mode or mode in rows:
            return {**blocked, 'reason': 'DUPLICATE_OR_MISSING_MODE'}
        opening = money(r.get('opening_amount', 0), precision=precision)
        current = money(r.get('sales_amount', 0), precision=precision)
        expected = money(r.get('expected_amount', 0), precision=precision)
        if current < 0 or opening < 0 or expected != opening + current:
            return {**blocked, 'reason': 'CURRENT_RECONCILIATION_INCONSISTENT'}
        rows[mode] = {'mode_of_payment': mode, 'opening_amount': opening,
                      'current_period_collections': current, 'old_expected_amount': expected}

    prior = {}
    for r in cashflow.get('by_mode') or []:
        mode = r.get('mode_of_payment')
        if not mode or mode in prior:
            return {**blocked, 'reason': 'DUPLICATE_PRIOR_MODE'}
        amount = money(r.get('prior_period_collections'), precision=precision)
        if amount < 0:
            return {**blocked, 'reason': 'NEGATIVE_PRIOR_COLLECTION'}
        prior[mode] = amount

    if sum(prior.values(), Decimal(0)) != money(cashflow.get('prior_period_collections'), precision=precision):
        return {**blocked, 'reason': 'PRIOR_TOTAL_MISMATCH'}
    if sum((v['current_period_collections'] for v in rows.values()), Decimal(0)) != money(cashflow.get('current_period_collections'), precision=precision):
        return {**blocked, 'reason': 'CURRENT_TOTAL_MISMATCH'}
    missing = sorted(k for k, v in prior.items() if v and k not in rows)
    if missing:
        return {**blocked, 'reason': 'PRIOR_MODE_MISSING_FROM_RECONCILIATION', 'missing_modes': missing}

    proposed = []
    for mode, r in rows.items():
        p = prior.get(mode, Decimal(0))
        proposed.append({
            'mode_of_payment': mode,
            'opening_amount': str(r['opening_amount']),
            'current_period_collections': str(r['current_period_collections']),
            'prior_period_collections': str(p),
            'current_expected_amount': str(r['old_expected_amount']),
            'proposed_expected_amount': str(r['old_expected_amount'] + p),
        })
    return {
        'ready': True, 'write_authorized': False,
        'closing_expected_amount_modified': False,
        'current_period_sales_adjustment': '0',
        'proposed_payment_reconciliation': proposed,
        'total_prior_receipts': str(sum(prior.values(), Decimal(0))),
        'reason': 'PREVIEW_ONLY_NOT_SUBMISSION_AUTHORIZED',
    }

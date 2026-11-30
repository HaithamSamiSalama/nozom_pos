"""Stage 70: verify a real unsaved POS Closing Entry against a prior-collection plan.

This module never writes or submits a document and never grants authorization.
The source of the plan must be the server-side closing reconciliation preflight.
"""
from __future__ import annotations

from decimal import Decimal, InvalidOperation


class PriorCollectionDraftMismatch(ValueError):
    pass


def _value(row, key, default=None):
    return row.get(key, default) if hasattr(row, 'get') else getattr(row, key, default)


def _amount(value):
    if isinstance(value, bool) or value is None:
        raise PriorCollectionDraftMismatch('INVALID_AMOUNT')
    try:
        num = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise PriorCollectionDraftMismatch('INVALID_AMOUNT') from exc
    if not num.is_finite() or num.as_tuple().exponent < -2:
        raise PriorCollectionDraftMismatch('INVALID_AMOUNT_PRECISION')
    return num


def validate_unsaved_native_draft(*, draft, opening_name, verified_preflight):
    """Create an independently verified *review-only* closing-row candidate.

    No setattr, insert, save, submit or commit. The draft must be new and owned
    by the requested opening. All mode rows must be accounted for exactly once.
    The original draft's expected totals must match the preflight's underlying
    current-period totals before prior collections are added.
    """
    if not draft or not isinstance(opening_name, str) or not opening_name:
        raise PriorCollectionDraftMismatch('MISSING_NATIVE_DRAFT')
    if _value(draft, 'pos_opening_entry') != opening_name:
        raise PriorCollectionDraftMismatch('DRAFT_OPENING_MISMATCH')
    if int(_value(draft, 'docstatus', 0) or 0) != 0:
        raise PriorCollectionDraftMismatch('DRAFT_NOT_DRAFT')
    is_new = getattr(draft, 'is_new', None)
    if not callable(is_new) or is_new() is not True:
        raise PriorCollectionDraftMismatch('PERSISTED_DRAFT_NOT_ALLOWED')
    if not isinstance(verified_preflight, dict):
        raise PriorCollectionDraftMismatch('MISSING_VERIFIED_PREFLIGHT')
    if (verified_preflight.get('ready_for_review') is not True
            or verified_preflight.get('write_authorized') is not False
            or verified_preflight.get('submission_authorized') is not False
            or str(verified_preflight.get('current_period_sales_adjustment')) != '0'):
        raise PriorCollectionDraftMismatch('PREFLIGHT_NOT_REVIEW_SAFE')
    bridge = verified_preflight.get('native_reconciliation_preview')
    if (not isinstance(bridge, dict) or bridge.get('posting_authorized') is not False
            or bridge.get('sale_amount_changed') is not False):
        raise PriorCollectionDraftMismatch('UNSAFE_NATIVE_BRIDGE')
    prior_total = _amount(verified_preflight.get('previous_period_collections_total'))
    if prior_total <= 0 or prior_total != _amount(bridge.get('prior_receipts')):
        raise PriorCollectionDraftMismatch('PRIOR_RECEIPTS_MISMATCH')
    current_rows = _value(draft, 'payment_reconciliation') or []
    proposed_rows = bridge.get('proposed_payment_reconciliation')
    if not isinstance(proposed_rows, list) or not current_rows or len(current_rows) != len(proposed_rows):
        raise PriorCollectionDraftMismatch('MODE_ROW_COUNT_MISMATCH')
    original = {}
    for row in current_rows:
        mode = _value(row, 'mode_of_payment')
        if not isinstance(mode, str) or not mode or mode in original:
            raise PriorCollectionDraftMismatch('DUPLICATE_NATIVE_MODE')
        original[mode] = row
    resolved = []
    seen = set()
    calculated_prior = Decimal(0)
    for row in proposed_rows:
        mode = _value(row, 'mode_of_payment')
        if mode not in original or mode in seen:
            raise PriorCollectionDraftMismatch('PROPOSED_MODE_MISMATCH')
        seen.add(mode)
        native = original[mode]
        opening = _amount(_value(native, 'opening_amount'))
        baseline = _amount(_value(native, 'expected_amount'))
        if opening != _amount(_value(row, 'opening_amount')):
            raise PriorCollectionDraftMismatch('NATIVE_OPENING_CHANGED')
        expected = _amount(_value(row, 'expected_amount'))
        actual = _amount(_value(row, 'closing_amount'))
        difference = _amount(_value(row, 'difference'))
        increment = expected - baseline
        if increment < 0 or actual < 0 or difference != actual - expected:
            raise PriorCollectionDraftMismatch('UNSAFE_DRAFT_RECONCILIATION')
        calculated_prior += increment
        resolved.append({
            'mode_of_payment': mode,
            'opening_amount': float(opening),
            'expected_amount': float(expected),
            'closing_amount': float(actual),
            'difference': float(difference),
        })
    if seen != set(original) or calculated_prior != prior_total:
        raise PriorCollectionDraftMismatch('COLLECTION_DRAFT_TOTAL_MISMATCH')
    return {
        'review_only': True,
        'write_authorized': False,
        'submission_authorized': False,
        'opening_name': opening_name,
        'previous_period_collections_total': str(prior_total),
        'candidate_payment_reconciliation': resolved,
    }

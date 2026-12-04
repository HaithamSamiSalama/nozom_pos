"""Stage 22: Prepare an ERPNext-compatible reconciliation from verified collections.

Strictly local in-memory proposal. This module cannot authorize POS Closing Entry
submission, change accounting, or bypass NOZOM's existing submit guard.
"""
from __future__ import annotations
from decimal import Decimal, InvalidOperation


class PriorClosingBridgeError(ValueError):
    pass


def _amount(value):
    if isinstance(value, bool) or value is None:
        raise PriorClosingBridgeError('INVALID_AMOUNT')
    try:
        amount = Decimal(str(value))
    except (ValueError, InvalidOperation, TypeError) as exc:
        raise PriorClosingBridgeError('INVALID_AMOUNT') from exc
    if not amount.is_finite() or amount.as_tuple().exponent < -2:
        raise PriorClosingBridgeError('AMOUNT_PRECISION_UNSUPPORTED')
    return amount


def propose_native_reconciliation(*, native_rows, verified_preflight):
    """Build complete proposed native payment_reconciliation without mutation.

    The preflight must have come from the server-side validated current opening;
    caller MUST recheck its source evidence under the submission lock. The
    existing NOZOM collection guard MUST NOT be bypassed by this proposal.
    """
    if not isinstance(verified_preflight, dict):
        raise PriorClosingBridgeError('MISSING_PREFLIGHT')
    if verified_preflight.get('ready_for_review') is not True:
        raise PriorClosingBridgeError('PREFLIGHT_NOT_READY')
    if verified_preflight.get('write_authorized') is not False or verified_preflight.get('submission_authorized') is not False:
        raise PriorClosingBridgeError('UNEXPECTED_WRITE_AUTHORIZATION')
    if str(verified_preflight.get('current_period_sales_adjustment')) != '0':
        raise PriorClosingBridgeError('SALES_MUTATION_DENIED')
    original = {}
    for r in native_rows:
        mode = r.get('mode_of_payment')
        if not mode or mode in original:
            raise PriorClosingBridgeError('INVALID_NATIVE_MODE')
        original[mode] = r
    projected = verified_preflight.get('proposed_reconciliation')
    if not isinstance(projected, list) or len(projected) != len(original):
        raise PriorClosingBridgeError('MODE_SET_MISMATCH')
    result = []
    visited = set()
    total_prior = Decimal(0)
    for row in projected:
        mode = row.get('mode_of_payment')
        if mode not in original or mode in visited:
            raise PriorClosingBridgeError('MODE_SET_MISMATCH')
        visited.add(mode)
        native = original[mode]
        opening = _amount(native.get('opening_amount'))
        current_expected = _amount(native.get('expected_amount'))
        old_actual = _amount(native.get('closing_amount'))
        new_opening = _amount(row.get('opening_amount'))
        current = _amount(row.get('current_period_collections'))
        previous = _amount(row.get('previous_period_collections'))
        expected = _amount(row.get('expected_amount'))
        actual = _amount(row.get('closing_amount'))
        difference = _amount(row.get('difference'))
        if previous < 0 or opening != new_opening or current_expected != opening + current:
            raise PriorClosingBridgeError('NATIVE_RECONCILIATION_MISMATCH')
        if expected != current_expected + previous or difference != actual - expected:
            raise PriorClosingBridgeError('PROPOSAL_ARITHMETIC_MISMATCH')
        # Native actual must not be silently used as an independent count.
        # The actual count MUST be from verified preflight, never native defaults.
        if actual < 0 or (old_actual < 0 and old_actual != current_expected):
            raise PriorClosingBridgeError('NEGATIVE_ACTUAL')
        total_prior += previous
        result.append({
            'mode_of_payment': mode,
            'opening_amount': float(opening),
            'expected_amount': float(expected),
            'closing_amount': float(actual),
            'difference': float(difference),
        })
    if visited != set(original):
        raise PriorClosingBridgeError('MODE_SET_MISMATCH')
    if total_prior != _amount(verified_preflight.get('previous_period_collections_total')):
        raise PriorClosingBridgeError('PRIOR_TOTAL_MISMATCH')
    return {'proposed_payment_reconciliation': result,
            'prior_receipts': str(total_prior),
            'sale_amount_changed': False,
            'posting_authorized': False}

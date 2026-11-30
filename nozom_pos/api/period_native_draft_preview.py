"""Stage 63 — read-only check that native draft closing rows match a server preview.

This deliberately does NOT install a submit hook, mutate the draft, authorize
collections, or replace period_closing_collection_guard's unconditional blocker.
The caller must obtain `closing` and `preview` from the server, and obtain
`explicit_count_rows` independently from the cashier (not from native defaults).
"""
from __future__ import annotations

from decimal import Decimal, InvalidOperation


class NativeDraftPreviewError(ValueError):
    pass


def _money(value):
    if value is None or isinstance(value, bool):
        raise NativeDraftPreviewError('INVALID_NATIVE_AMOUNT')
    try:
        n = Decimal(str(value))
    except (ValueError, TypeError, InvalidOperation) as exc:
        raise NativeDraftPreviewError('INVALID_NATIVE_AMOUNT') from exc
    if not n.is_finite() or n.as_tuple().exponent < -2:
        raise NativeDraftPreviewError('INVALID_NATIVE_AMOUNT')
    return n


def _rows_by_mode(rows):
    if not isinstance(rows, (list, tuple)) or not rows:
        raise NativeDraftPreviewError('NATIVE_PAYMENT_ROWS_REQUIRED')
    result = {}
    for raw in rows:
        if not isinstance(raw, dict):
            raise NativeDraftPreviewError('INVALID_NATIVE_ROW')
        mode = raw.get('mode_of_payment')
        if not isinstance(mode, str) or not mode or mode in result:
            raise NativeDraftPreviewError('DUPLICATE_OR_INVALID_MODE')
        result[mode] = raw
    return result


def preview_native_draft_closing(*, closing, server_preview, explicit_count_rows,
                                 cash_modes=(), denomination_total=None):
    """Validate native draft and produce an *unapplied* closing reconciliation.

    `closing`: server-loaded as_dict of a draft POS Closing Entry.
    `server_preview`: from trusted server get_closing_preview(opening_name).
    `explicit_count_rows`: actual counts independently entered by the cashier.
    No persisted closing can be modified by this helper.
    """
    if not isinstance(closing, dict) or int(closing.get('docstatus') or 0) != 0:
        raise NativeDraftPreviewError('CLOSING_MUST_BE_DRAFT')
    opening_name = closing.get('pos_opening_entry')
    if not opening_name or not isinstance(server_preview, dict):
        raise NativeDraftPreviewError('MISSING_SERVER_PREVIEW')
    # Require caller to prove preview identity, not pass anonymous/mismatched data.
    if server_preview.get('pos_opening_entry') != opening_name:
        raise NativeDraftPreviewError('OPENING_PREVIEW_MISMATCH')
    cashflow = server_preview.get('prior_period_cashflow')
    if not isinstance(cashflow, dict) or cashflow.get('ready_for_closing_reconciliation') is not True:
        raise NativeDraftPreviewError('UNVERIFIED_COLLECTION_CASHFLOW')
    preview_rows = _rows_by_mode(server_preview.get('payments'))
    native_rows = _rows_by_mode(closing.get('payment_reconciliation'))
    counted_rows = _rows_by_mode(explicit_count_rows)
    if set(preview_rows) != set(native_rows) or set(native_rows) != set(counted_rows):
        raise NativeDraftPreviewError('NATIVE_MODE_SET_MISMATCH')
    for mode, original in preview_rows.items():
        native = native_rows[mode]
        if (_money(native.get('opening_amount')) != _money(original.get('opening_amount'))
                or _money(native.get('expected_amount')) != _money(original.get('expected_amount'))):
            raise NativeDraftPreviewError('NATIVE_BASELINE_MISMATCH')
        # Actual draft counts cannot be inferred from the expected balance.
        if _money(native.get('closing_amount')) != _money(counted_rows[mode].get('closing_amount')):
            raise NativeDraftPreviewError('DRAFT_ACTUAL_COUNT_MISMATCH')
    from nozom_pos.api.period_drawer_submit_preflight import build_submission_preflight
    preflight = build_submission_preflight(
        payment_rows=list(preview_rows.values()), cashflow=cashflow,
        reconciliation_rows=list(counted_rows.values()),
        cash_modes=cash_modes, denomination_total=denomination_total)
    bridge = preflight['native_reconciliation_preview']
    if (preflight.get('submission_authorized') is not False
            or preflight.get('write_authorized') is not False
            or bridge.get('posting_authorized') is not False
            or bridge.get('sale_amount_changed') is not False):
        raise NativeDraftPreviewError('UNEXPECTED_AUTHORIZATION')
    return {
        'pos_opening_entry': opening_name,
        'draft_closing_name': closing.get('name'),
        'ready_for_review': True,
        'submission_authorized': False,
        'payment_posting_authorized': False,
        'existing_submit_guard_retained': True,
        'previous_period_collections_total': preflight['previous_period_collections_total'],
        'proposed_payment_reconciliation': bridge['proposed_payment_reconciliation'],
    }

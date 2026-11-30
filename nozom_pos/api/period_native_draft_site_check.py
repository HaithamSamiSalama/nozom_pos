"""Stage 64: inspect an existing saved native POS Closing Entry draft, read only.

Not whitelisted. No saving, submitting, or payment posting. This check is
advisory and MUST NOT be used as a substitute for the existing submit guard.
"""
from __future__ import annotations

from nozom_pos.api.period_native_draft_preview import preview_native_draft_closing


class NativeSiteCheckError(ValueError):
    pass


def inspect_saved_draft(*, closing_name, explicit_count_rows, cash_denominations=None):
    """Read the draft and trusted live server preview, then validate user-supplied counts.

    This function requires an already-saved DRAFT; it cannot accept caller-supplied
    `closing` or `server_preview` in place of trusted server data.
    """
    import frappe
    from nozom_pos.api.closing import get_closing_preview, _normalize_denoms
    from nozom_pos.api.period_drawer_plan import money

    if not isinstance(closing_name, str) or not closing_name.strip():
        raise NativeSiteCheckError('CLOSING_NAME_REQUIRED')
    closing = frappe.get_doc('POS Closing Entry', closing_name)
    if not frappe.has_permission('POS Closing Entry', 'read', doc=closing):
        frappe.throw('Not permitted to inspect POS closing', frappe.PermissionError)
    if closing.docstatus != 0:
        raise NativeSiteCheckError('CLOSING_MUST_BE_DRAFT')
    opening_name = closing.get('pos_opening_entry')
    if not opening_name:
        raise NativeSiteCheckError('MISSING_OPENING')
    opening = frappe.get_doc('POS Opening Entry', opening_name)
    if not frappe.has_permission('POS Opening Entry', 'read', doc=opening):
        frappe.throw('Not permitted to inspect POS opening', frappe.PermissionError)
    if opening.docstatus != 1 or opening.status != 'Open':
        raise NativeSiteCheckError('OPENING_NOT_ACTIVE')
    if closing.get('company') != opening.get('company') or closing.get('pos_profile') != opening.get('pos_profile'):
        raise NativeSiteCheckError('CLOSING_OPENING_IDENTITY_MISMATCH')
    if isinstance(explicit_count_rows, str):
        explicit_count_rows = frappe.parse_json(explicit_count_rows)
    preview = get_closing_preview(opening_name)
    denomination_total = None
    if cash_denominations not in (None, '', []):
        _rows, total, provided = _normalize_denoms(cash_denominations)
        if not provided:
            raise NativeSiteCheckError('INVALID_CASH_DENOMINATIONS')
        denomination_total = str(money(total))
    result = preview_native_draft_closing(
        closing=closing.as_dict(),
        server_preview=preview,
        explicit_count_rows=explicit_count_rows,
        cash_modes=preview['cash']['modes'],
        denomination_total=denomination_total,
    )
    if result.get('submission_authorized') is not False or result.get('payment_posting_authorized') is not False:
        raise NativeSiteCheckError('UNEXPECTED_AUTHORIZATION')
    return {'check': 'STAGE64_SAVED_DRAFT_READ_ONLY', **result}

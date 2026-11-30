"""Scoped UI facade for pilot consolidated POS collections.

No route grants posting by itself: the internal service checks both site flags,
source closing, ledger, POS Profile, System Manager, locks and accounting.
"""
from __future__ import annotations


def _resolve_context(pos_invoice):
    import frappe
    if 'System Manager' not in frappe.get_roles(frappe.session.user):
        frappe.throw('Previous-period collection pilot requires System Manager', frappe.PermissionError)
    pos = frappe.get_doc('POS Invoice', pos_invoice)
    if not frappe.has_permission('POS Invoice', 'read', doc=pos):
        frappe.throw('POS Invoice read denied', frappe.PermissionError)
    if (int(pos.docstatus or 0) != 1 or pos.status != 'Consolidated'
            or int(pos.get('is_return') or 0) or not pos.consolidated_invoice):
        raise ValueError('NOT_SUBMITTED_CONSOLIDATED_INVOICE')
    si = frappe.get_doc('Sales Invoice', pos.consolidated_invoice)
    if not frappe.has_permission('Sales Invoice', 'read', doc=si):
        frappe.throw('Sales Invoice read denied', frappe.PermissionError)
    if (int(si.docstatus or 0) != 1 or si.company != pos.company
            or si.customer != pos.customer or si.currency != pos.currency):
        raise ValueError('ACCOUNTING_INVOICE_MISMATCH')
    profile = frappe.get_doc('POS Profile', pos.pos_profile)
    from nozom_pos.api.period_collection_posting import validate_profile_collection_policy
    validate_profile_collection_policy(profile)
    openings = frappe.get_all('POS Opening Entry', filters={
        'status': 'Open', 'docstatus': 1, 'user': frappe.session.user,
        'company': pos.company, 'pos_profile': pos.pos_profile,
    }, fields=['name'], limit_page_length=2)
    if len(openings) != 1:
        raise ValueError('COLLECTING_OPENING_NOT_UNIQUE')
    opening_name = openings[0]['name']
    if not frappe.has_permission('POS Opening Entry', 'read', opening_name):
        frappe.throw('Opening read denied', frappe.PermissionError)
    return pos, si, profile, opening_name


def _pilot_enabled(frappe):
    return (frappe.conf.get('nozom_pos_prior_collections_enabled') is True
            and frappe.conf.get('nozom_pos_prior_closing_enabled') is True)


@__import__('frappe').whitelist()
def get_consolidated_collection_context(pos_invoice):
    import frappe
    # Frontend can show the disabled explanation; never disclose payment data
    # to an unauthorized user.
    if not _pilot_enabled(frappe):
        return {'can_collect': False, 'reason': 'PILOT_DISABLED'}
    pos, si, profile, opening_name = _resolve_context(pos_invoice)
    from nozom_pos.api.period_collection_posting import resolve_original_opening
    origin = resolve_original_opening(frappe, pos)
    if origin == opening_name:
        raise ValueError('NOT_PREVIOUS_PERIOD')
    from nozom_pos.api.period_collection_display import project_consolidated_invoice
    view = project_consolidated_invoice(pos)
    if not view:
        raise ValueError('SOURCE_PAYMENT_VIEW_UNAVAILABLE')
    source_due = float(view['nozom_collection_outstanding'])
    amount = min(float(si.outstanding_amount or 0), source_due)
    return {
        'can_collect': amount > 0,
        'opening': opening_name,
        'source_invoice': pos.name,
        'accounting_invoice': si.name,
        'outstanding': amount,
        'source_total': view['nozom_collection_total'],
        'source_paid_amount': view['nozom_collection_paid'],
        'source_outstanding': amount,
        'currency': si.currency,
        'modes': [r.mode_of_payment for r in profile.get('payments') or [] if r.mode_of_payment],
    }


@__import__('frappe').whitelist()
def collect_consolidated_from_pos(pos_invoice, mode_of_payment, amount, request_id):
    import frappe
    if not _pilot_enabled(frappe):
        raise ValueError('PILOT_DISABLED')
    pos, si, profile, opening_name = _resolve_context(pos_invoice)
    if mode_of_payment not in {r.mode_of_payment for r in profile.get('payments') or []}:
        raise ValueError('MODE_NOT_IN_PROFILE')
    from nozom_pos.api.period_collection_posting import collect_consolidated_pos_payment
    result = collect_consolidated_pos_payment(
        pos_invoice=pos.name, collecting_opening=opening_name,
        mode_of_payment=mode_of_payment, amount=amount, request_id=request_id,
    )
    return result

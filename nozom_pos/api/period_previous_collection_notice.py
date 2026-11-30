"""Read-only proof that a POS invoice belongs to an earlier closing/session.

This is presentation metadata only, never payment authorization.
"""
import frappe
from frappe.utils import get_datetime


def previous_period_notice(doctype, name, pos_profile):
    if doctype not in ("POS Invoice", "Sales Invoice"):
        frappe.throw("Unsupported invoice type")
    doc = frappe.get_doc(doctype, name)
    if not frappe.has_permission(doctype, "read", doc=doc):
        frappe.throw("Not permitted", frappe.PermissionError)

    profile = doc.get("pos_profile") or pos_profile
    if not profile:
        return {"requires_confirmation": False, "reason": "NO_PROFILE"}
    opening = frappe.get_all(
        "POS Opening Entry",
        filters={"user": frappe.session.user, "pos_profile": profile,
                 "company": doc.company, "docstatus": 1, "status": "Open"},
        fields=["name", "period_start_date"],
        order_by="period_start_date desc", limit_page_length=2,
    )
    if len(opening) != 1:
        return {"requires_confirmation": False, "reason": "NO_UNIQUE_ACTIVE_OPENING"}
    active = opening[0]
    closing_name = doc.get("pos_closing_entry")
    if doctype == "POS Invoice":
        links = frappe.get_all(
            "POS Invoice Reference",
            filters={"parenttype": "POS Closing Entry", "pos_invoice": name},
            fields=["parent"], limit_page_length=2,
        )
        if len(links) > 1:
            return {"requires_confirmation": False, "reason": "AMBIGUOUS_CLOSING"}
        if links:
            closing_name = links[0].parent
    if closing_name:
        close = frappe.db.get_value("POS Closing Entry", closing_name,
                                    ["docstatus", "pos_opening_entry"], as_dict=True)
        if not close or close.docstatus != 1:
            return {"requires_confirmation": False, "reason": "UNVERIFIED_CLOSING"}
        previous = close.pos_opening_entry != active.name
        return {"requires_confirmation": previous, "reason": "PREVIOUS_CLOSED_SESSION" if previous else "CURRENT_SESSION"}
    # Unconsolidated invoice: use full posting timestamp, not calendar date.
    if not doc.get("posting_date") or not doc.get("posting_time"):
        return {"requires_confirmation": False, "reason": "MISSING_POSTING_TIMESTAMP"}
    invoice_time = get_datetime(f"{doc.posting_date} {doc.posting_time}")
    previous = invoice_time < get_datetime(active.period_start_date)
    return {"requires_confirmation": previous, "reason": "BEFORE_CURRENT_OPENING" if previous else "CURRENT_SESSION"}


@frappe.whitelist()
def get_previous_period_notice(doctype, name, pos_profile=None):
    return previous_period_notice(doctype, name, pos_profile)

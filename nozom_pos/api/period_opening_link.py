"""NOZOM POS: exact POS-opening association for new POS invoices.

A date or cashier match is never evidence for *display* membership. The hook
only assigns a new online invoice when exactly one active opening exists.
Offline replay must supply its original opening; it must not inherit today's.
"""
import frappe
from frappe import _

FIELD = "nozom_pos_opening_entry"


def ensure_opening_link_custom_field():
    """Explicit, idempotent site migration for the Stage52 link."""
    from frappe.custom.doctype.custom_field.custom_field import create_custom_fields
    create_custom_fields({
        "POS Invoice": [{
            "fieldname": FIELD,
            "label": "NOZOM POS Opening Entry",
            "fieldtype": "Link",
            "options": "POS Opening Entry",
            "read_only": 1,
            "hidden": 1,
            "no_copy": 1,
            "description": "Original cashier opening; never inferred from invoice dates",
        }],
    }, update=True)
    frappe.clear_cache(doctype="POS Invoice")
    return FIELD


def validate_opening(opening_name, cashier, pos_profile, company=None, require_open=False):
    if not opening_name:
        frappe.throw(_("POS Opening Entry is required."))
    opening = frappe.db.get_value(
        "POS Opening Entry", opening_name,
        ["name", "user", "pos_profile", "company", "docstatus", "status"], as_dict=True,
    )
    if (not opening or int(opening.docstatus or 0) != 1
            or opening.user != cashier or opening.pos_profile != pos_profile
            or (company and opening.company != company)
            or (require_open and opening.status != "Open")):
        frappe.throw(_("The POS Opening Entry does not belong to this cashier/profile/company."))
    return opening


def bind_new_pos_invoice(doc, method=None):
    """Set once at insert, never rewrite old invoices.

    The one-opening lookup is a server-side identity resolution for online
    cashier-created invoices, not an attempt to infer from posting dates.
    """
    if doc.doctype not in ("POS Invoice", "Sales Invoice"):
        return

    if doc.doctype == "Sales Invoice":
        from frappe.utils import cint

        if (
            not cint(doc.get("is_pos"))
            or not cint(doc.get("is_created_using_pos"))
            or cint(doc.get("is_consolidated"))
        ):
            return

    if not frappe.db.has_column(doc.doctype, FIELD):
        return  # sites not yet migrated: no field, no guess
    profile = doc.get("pos_profile")
    if not profile:
        return
    cashier = doc.get("owner") or frappe.session.user
    existing = doc.get(FIELD)
    if existing:
        validate_opening(existing, cashier, profile, doc.get("company"))
        return
    if doc.get("nozom_idempotency_key"):
        return  # offline replay without a link: never substitute the current opening
    openings = frappe.db.get_all(
        "POS Opening Entry",
        filters={
            "user": cashier,
            "pos_profile": profile,
            "company": doc.get("company"),
            "status": "Open",
            "docstatus": 1,
        },
        fields=["name", "company"], limit_page_length=2,
    )
    openings = [r for r in openings if not doc.get("company") or r.company == doc.company]
    if len(openings) == 1:
        doc.set(FIELD, openings[0].name)
    # zero/multiple opening => unlinked and invisible under strict period filter

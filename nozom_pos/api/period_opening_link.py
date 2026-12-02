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


def bind_draft_execution(doc, method=None):
    """Bind an existing POS draft to its actual execution period.

    Never change submitted documents.
    Never replace historical offline execution timestamps.
    Never reassign historical offline openings.
    """
    from frappe.utils import cint, cstr, now_datetime, getdate, add_days

    if doc.doctype not in ("POS Invoice", "Sales Invoice"):
        return

    if cint(doc.docstatus) not in (0, 1):
        return

    if doc.flags.get("nozom_offline_sync"):
        return

    if doc.doctype == "Sales Invoice":
        if (
            not cint(doc.get("is_pos"))
            or not cint(doc.get("is_created_using_pos"))
            or cint(doc.get("is_consolidated"))
        ):
            return

    if cint(doc.get("is_return")):
        return

    previous = doc.get_doc_before_save()

    if not previous or cint(previous.docstatus) != 0:
        return

    # Draft re-save: refresh date/time without posting,
    # collecting money, or requiring a new opening.
    if cint(doc.docstatus) == 0:
        execution = now_datetime()

        old_posting = getdate(previous.posting_date)
        old_due = getdate(
            previous.due_date or previous.posting_date
        )

        credit_days = max(
            0, (old_due - old_posting).days
        )

        doc.set("set_posting_time", 1)
        doc.set("posting_date", execution.date())
        doc.set("posting_time", execution.time())

        if doc.meta.has_field("due_date"):
            doc.set(
                "due_date",
                add_days(execution.date(), credit_days)
            )

        return


    profile = cstr(doc.get("pos_profile")).strip()

    if not profile:
        return

    if not frappe.db.has_column(doc.doctype, FIELD):
        frappe.throw(_("POS opening linkage is not installed."))

    cashier = frappe.session.user
    company = doc.get("company")

    openings = frappe.db.get_all(
        "POS Opening Entry",
        filters={
            "user": cashier,
            "pos_profile": profile,
            "company": company,
            "status": "Open",
            "docstatus": 1,
        },
        fields=["name"],
        limit_page_length=2,
    )

    if len(openings) != 1:
        frappe.throw(
            _("Exactly one active POS Opening Entry is required to execute this draft.")
        )

    opening = openings[0].name

    validate_opening(
        opening,
        cashier,
        profile,
        company,
        require_open=True,
    )

    execution = now_datetime()

    old_posting = getdate(previous.posting_date)
    old_due = getdate(previous.due_date or previous.posting_date)

    credit_days = max(0, (old_due - old_posting).days)

    doc.set("set_posting_time", 1)
    doc.set("posting_date", execution.date())
    doc.set("posting_time", execution.time())
    doc.set("due_date", add_days(execution.date(), credit_days))

    doc.set(FIELD, opening)

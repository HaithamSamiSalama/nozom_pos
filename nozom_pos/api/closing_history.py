"""Read-only POS closing history."""

import frappe
from frappe import _
from frappe.utils import cint, getdate

DOCTYPE = "POS Closing Entry"


def _scope(opening_entry):
    if not opening_entry:
        frappe.throw(_("POS Opening Entry is required."))

    opening = frappe.get_doc("POS Opening Entry", opening_entry)
    opening.check_permission("read")

    if (
        opening.user != frappe.session.user
        or opening.docstatus != 1
        or opening.status != "Open"
    ):
        frappe.throw(
            _("Invalid active POS period."),
            frappe.PermissionError
        )

    profile = frappe.get_doc("POS Profile", opening.pos_profile)
    profile.check_permission("read")

    if profile.company != opening.company:
        frappe.throw(
            _("Invalid POS Profile."),
            frappe.PermissionError
        )

    frappe.has_permission(DOCTYPE, "read", throw=True)

    return {
        "company": opening.company,
        "pos_profile": opening.pos_profile,
        "user": frappe.session.user,
        "docstatus": 1,
        "status": "Submitted",
    }


@frappe.whitelist()
def get_history(
    opening_entry,
    from_date=None,
    to_date=None,
    search=None,
    start=0,
):
    filters = _scope(opening_entry)
    start = max(0, cint(start))

    if from_date and to_date:
        if getdate(from_date) > getdate(to_date):
            frappe.throw(_("Invalid date range."))

        filters["posting_date"] = [
            "between",
            [getdate(from_date), getdate(to_date)]
        ]

    elif from_date:
        filters["posting_date"] = [">=", getdate(from_date)]

    elif to_date:
        filters["posting_date"] = ["<=", getdate(to_date)]

    if search:
        filters["name"] = [
            "like",
            "%" + str(search)[:140] + "%"
        ]

    rows = frappe.get_list(
        DOCTYPE,
        filters=filters,
        fields=[
            "name",
            "user",
            "pos_profile",
            "period_start_date",
            "period_end_date",
            "posting_date",
            "grand_total",
        ],
        order_by="period_end_date desc, name desc",
        limit_start=start,
        limit_page_length=51,
    )

    return {
        "rows": rows[:50],
        "has_more": len(rows) > 50,
    }


@frappe.whitelist()
def get_report(opening_entry, closing_entry):
    scope = _scope(opening_entry)

    doc = frappe.get_doc(DOCTYPE, closing_entry)
    doc.check_permission("read")

    for field, expected in scope.items():
        if doc.get(field) != expected:
            frappe.throw(
                _("Access denied."),
                frappe.PermissionError
            )

    from nozom_pos.api.closing import get_closing_report_data

    data = get_closing_report_data(doc.name)

    data["can_print"] = bool(
        frappe.has_permission(DOCTYPE, "print", doc=doc)
    )

    return data

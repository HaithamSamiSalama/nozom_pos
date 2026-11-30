"""Read-only audit of consolidated POS group receivables and rounding.

No payment authorization, GL mutation, or closing changes. Original POS balances
remain historical snapshots after consolidation; do not treat them as current AR.
"""
from __future__ import annotations
from decimal import Decimal, ROUND_HALF_UP

import frappe
from frappe import _


def _d(value):
    return Decimal(str(value or 0))


def summarize_group(rows, consolidated, *, precision=2):
    """Pure group accounting reconciliation (never a payment authorization)."""
    if not consolidated:
        return {"safe_to_collect": False, "reason": "MISSING_ACCOUNTING_INVOICE"}
    if int(consolidated.get("docstatus") or 0) != 1:
        return {"safe_to_collect": False, "reason": "ACCOUNTING_INVOICE_NOT_SUBMITTED"}
    if not rows:
        return {"safe_to_collect": False, "reason": "NO_SOURCE_INVOICES"}
    names = [r.get("name") for r in rows]
    if not all(names) or len(set(names)) != len(names):
        return {"safe_to_collect": False, "reason": "DUPLICATE_OR_MISSING_SOURCES"}
    for r in rows:
        if (r.get("consolidated_invoice") != consolidated.get("name")
                or r.get("company") != consolidated.get("company")
                or r.get("customer") != consolidated.get("customer")
                or int(r.get("docstatus") or 0) != 1):
            return {"safe_to_collect": False, "reason": "SOURCE_MISMATCH"}
    unit = Decimal(1).scaleb(-precision)
    def fmt(value):
        return str(value.quantize(unit, rounding=ROUND_HALF_UP))
    total = sum((_d(r.get("grand_total")) for r in rows), Decimal(0))
    paid = sum((_d(r.get("paid_amount")) for r in rows), Decimal(0))
    due = sum((_d(r.get("outstanding_amount")) for r in rows), Decimal(0))
    si_total = _d(consolidated.get("grand_total"))
    si_paid = _d(consolidated.get("paid_amount"))
    si_due = _d(consolidated.get("outstanding_amount"))
    # Returns may have negative totals; report them, but never infer collectability.
    unpaid = [
        {"name": r["name"], "source_due": fmt(_d(r.get("outstanding_amount")))}
        for r in rows if _d(r.get("outstanding_amount")) > 0 and not int(r.get("is_return") or 0)
    ]
    return {
        "safe_to_collect": False,
        "reason": "SOURCE_ALLOCATION_AND_SESSION_LEDGER_REQUIRED",
        "source_count": len(rows),
        "source_total": fmt(total), "source_paid": fmt(paid), "source_due": fmt(due),
        "accounting_total": fmt(si_total), "accounting_paid": fmt(si_paid),
        "accounting_due": fmt(si_due),
        "total_difference": fmt(si_total - total),
        "due_difference": fmt(si_due - due),
        "source_unpaid": unpaid,
        "notes": "Historical source due is not a payment instruction; existing PE allocations must be audited.",
    }


@frappe.whitelist()
def inspect_consolidated_group(sales_invoice: str):
    """Read-only; per-document permissions are checked, not just doctype access."""
    frappe.has_permission("Sales Invoice", "read", throw=True)
    invoice = frappe.get_doc("Sales Invoice", sales_invoice)
    if not frappe.has_permission("Sales Invoice", "read", doc=invoice):
        frappe.throw(_("Not permitted to inspect this Sales Invoice."), frappe.PermissionError)
    if not invoice.get("is_pos") or not invoice.get("is_consolidated"):
        return {"safe_to_collect": False, "reason": "NOT_POS_CONSOLIDATION"}
    frappe.has_permission("POS Invoice", "read", throw=True)
    names = frappe.get_all(
        "POS Invoice", filters={"consolidated_invoice": invoice.name},
        pluck="name", limit_page_length=0,
    )
    rows = []
    for name in names:
        pos = frappe.get_doc("POS Invoice", name)
        if not frappe.has_permission("POS Invoice", "read", doc=pos):
            frappe.throw(_("Not permitted to inspect linked POS invoices."), frappe.PermissionError)
        rows.append(pos.as_dict())
    # Currency precision can be >2, e.g. KWD; default only if missing.
    from frappe.utils import cint
    precision = cint(invoice.precision("grand_total"))
    return {"sales_invoice": invoice.name, **summarize_group(rows, invoice.as_dict(), precision=precision)}

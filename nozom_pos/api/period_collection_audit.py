"""Read-only eligibility inspection for prior-period POS receivables.

Deliberately does NOT authorize or create a Payment Entry. Consolidated POS
invoices require an allocation ledger and session-aware closing reconciliation
before collection can be enabled safely.
"""

from __future__ import annotations

from decimal import Decimal

import frappe
from frappe import _


def _money(value) -> Decimal:
    return Decimal(str(value or 0))


def classify_collection(pos, consolidated=None, *, allocated_to_source=0):
    """Pure, conservative classification using accounting documents as evidence.

    Args use dictionaries; no database activity. `allocated_to_source` is a future
    allocation-ledger balance, NOT payment history inferred from the consolidated SI.
    """
    if not pos or int(pos.get("docstatus") or 0) != 1:
        return {"eligible": False, "reason": "NOT_SUBMITTED"}
    if int(pos.get("is_return") or 0):
        return {"eligible": False, "reason": "RETURN_INVOICE"}
    if _money(pos.get("outstanding_amount")) <= 0:
        return {"eligible": False, "reason": "NO_SOURCE_OUTSTANDING"}
    if pos.get("status") != "Consolidated":
        return {"eligible": False, "reason": "USE_EXISTING_POS_PAYMENT_FLOW"}
    if not pos.get("consolidated_invoice") or not consolidated:
        return {"eligible": False, "reason": "MISSING_CONSOLIDATED_INVOICE"}
    if int(consolidated.get("docstatus") or 0) != 1:
        return {"eligible": False, "reason": "CONSOLIDATED_NOT_SUBMITTED"}
    if pos.get("company") != consolidated.get("company"):
        return {"eligible": False, "reason": "COMPANY_MISMATCH"}
    if pos.get("customer") != consolidated.get("customer"):
        return {"eligible": False, "reason": "CUSTOMER_MISMATCH"}
    source_due = _money(pos.get("outstanding_amount")) - _money(allocated_to_source)
    si_due = _money(consolidated.get("outstanding_amount"))
    if source_due <= 0:
        return {"eligible": False, "reason": "ALREADY_ALLOCATED"}
    if si_due <= 0:
        return {"eligible": False, "reason": "NO_ACCOUNTING_RECEIVABLE"}
    # This is a review-only amount: do not represent it as permission to collect.
    return {
        "eligible": False,
        "reason": "ALLOCATION_LEDGER_NOT_IMPLEMENTED",
        "source_outstanding": str(source_due),
        "accounting_outstanding": str(si_due),
        "review_amount": str(min(source_due, si_due)),
        "rounding_difference": str(si_due - source_due),
    }


@frappe.whitelist()
def inspect_prior_period_collection(pos_invoice: str):
    """Inspect a POS invoice and its consolidated SI without mutating records."""
    frappe.has_permission("POS Invoice", "read", throw=True)
    pos = frappe.get_doc("POS Invoice", pos_invoice)
    if not frappe.has_permission("POS Invoice", "read", doc=pos):
        frappe.throw(_("Not permitted to inspect this POS Invoice."), frappe.PermissionError)

    consolidated = None
    si_name = pos.get("consolidated_invoice")
    if si_name:
        frappe.has_permission("Sales Invoice", "read", throw=True)
        si = frappe.get_doc("Sales Invoice", si_name)
        if not frappe.has_permission("Sales Invoice", "read", doc=si):
            frappe.throw(_("Not permitted to inspect the linked Sales Invoice."), frappe.PermissionError)
        consolidated = si.as_dict()

    outcome = classify_collection(pos.as_dict(), consolidated)
    return {
        "pos_invoice": pos.name,
        "consolidated_invoice": si_name,
        "status": pos.status,
        "source_outstanding": str(_money(pos.get("outstanding_amount"))),
        "consolidated_outstanding": (
            str(_money(consolidated.get("outstanding_amount"))) if consolidated else None
        ),
        **outcome,
    }

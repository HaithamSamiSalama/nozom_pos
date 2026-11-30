"""Fail-closed guard: do not close a drawer while prior collections are unaccounted.

Until the actual closing reconciliation consumes durable NOZOM POS Collection
records, any such record for the opening blocks closing. Does not post or edit.
"""
from __future__ import annotations


class PriorCollectionsNotReconciled(ValueError):
    pass


def closing_collection_verdict(*, schema_present: bool, collection_rows) -> dict:
    """Pure gate; a nonempty collection ledger requires full closing integration.

    Pending/Posted/Reversed/unknown statuses all fail closed: there is currently
    no safe proof that they have been represented in drawer totals and reversals.
    """
    if not schema_present:
        return {"safe": True, "reason": "NO_COLLECTION_SCHEMA"}
    rows = list(collection_rows or [])
    if rows:
        raise PriorCollectionsNotReconciled("PRIOR_COLLECTIONS_NOT_IN_CLOSING_RECONCILIATION")
    return {"safe": True, "reason": "NO_PRIOR_COLLECTION_RECORDS"}


def enforce_opening_collection_guard(opening_name, *, closing=None):
    """Read only, server-side, before creating a POS Closing Entry.

    No operational dependency on collection DocType before migration. Once the
    DocType exists, any collection belonging to the opening blocks closing
    until actual reconciliation wiring is implemented and tested.
    """
    import frappe
    if not frappe.db.exists("DocType", "NOZOM POS Collection"):
        return closing_collection_verdict(schema_present=False, collection_rows=[])
    records = frappe.get_all(
        "NOZOM POS Collection",
        filters={"collecting_pos_opening_entry": opening_name},
        fields=["name", "status"],
        limit_page_length=1,
    )
    if records:
        if closing is None:
            return closing_collection_verdict(schema_present=True, collection_rows=records)
        ctx = getattr(frappe.flags, 'nozom_prior_closing_context', None)
        from nozom_pos.api.period_prior_closing_runtime import verify_native_submit
        verify_native_submit(closing, ctx)
        return {'safe': True, 'reason': 'VERIFIED_PRIOR_COLLECTION_CLOSING'}
    return closing_collection_verdict(schema_present=True, collection_rows=records)

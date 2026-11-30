"""Block native ERPNext POS Closing Entry submissions with unintegrated prior receipts.

This is a defensive document event and never changes native accounting or invoices.
The same fail-closed predicate as the NOZOM API is applied to direct ERPNext submits.
"""
from __future__ import annotations


def before_submit_pos_closing(doc, method=None):
    """Document event on POS Closing Entry before_submit (read-only)."""
    opening_name = doc.get('pos_opening_entry')
    if not isinstance(opening_name, str) or not opening_name.strip():
        raise ValueError('MISSING_POS_OPENING_ENTRY')
    from nozom_pos.api.period_closing_collection_guard import enforce_opening_collection_guard
    return enforce_opening_collection_guard(opening_name, closing=doc)

"""Read-only display of receipts attributed to consolidated POS source invoices.

Submitted Payment Entry evidence is required; original POS Invoice fields are not mutated.
"""
import frappe
from frappe.utils import flt


def project_consolidated_invoice(doc):
    """Project source-specific collections; do not treat the whole merged SI as this source."""
    if doc.get('doctype') != 'POS Invoice' or doc.get('status') != 'Consolidated' or not doc.get('consolidated_invoice'):
        return None
    original = flt(doc.get('grand_total'), 2)
    original_paid = flt(doc.get('paid_amount'), 2)
    if original < 0 or original_paid < 0 or original_paid > original + 0.01:
        raise ValueError('SOURCE_PAYMENT_TOTAL_INCONSISTENT')
    rows = frappe.get_all('NOZOM POS Collection', filters={
        'source_pos_invoice': doc.get('name'), 'status': 'Posted',
    }, fields=['payment_entry', 'amount', 'consolidated_sales_invoice', 'mode_of_payment'])
    collected = 0.0
    receipts = []
    for row in rows:
        if row.consolidated_sales_invoice != doc.get('consolidated_invoice') or not row.payment_entry:
            raise ValueError('SOURCE_COLLECTION_EVIDENCE_MISMATCH')
        pe = frappe.db.get_value('Payment Entry', row.payment_entry, ['docstatus', 'payment_type'], as_dict=True)
        if not pe or int(pe.docstatus) != 1 or pe.payment_type != 'Receive':
            raise ValueError('SOURCE_PAYMENT_NOT_SUBMITTED')
        collected += flt(row.amount, 2)
        receipts.append({'mode_of_payment': row.mode_of_payment, 'amount': flt(row.amount, 2)})
    paid = round(original_paid + collected, 2)
    if paid > original + 0.01:
        raise ValueError('SOURCE_COLLECTION_EXCEEDS_TOTAL')
    outstanding = max(0, round(original - paid, 2))
    return {
        'nozom_collection_paid': paid,
        'nozom_collection_outstanding': outstanding,
        'nozom_collection_status': 'Paid' if outstanding <= 0.005 else ('Partially Paid' if paid > 0.005 else 'Unpaid'),
        'nozom_collection_total': original,
        'nozom_collection_receipts': receipts,
    }


@frappe.whitelist()
def get_consolidated_payment_view(pos_invoice):
    doc = frappe.get_doc('POS Invoice', pos_invoice)
    if not frappe.has_permission('POS Invoice', 'read', doc=doc):
        frappe.throw('Not permitted to read POS Invoice', frappe.PermissionError)
    result = project_consolidated_invoice(doc)
    if not result:
        frappe.throw('Not a consolidated POS Invoice')
    return result

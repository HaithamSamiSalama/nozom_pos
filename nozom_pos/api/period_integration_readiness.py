"""Stage 31: strictly read-only ERPNext site readiness diagnostics.

No payments, closing, schema updates, flags, configuration or transactions created.
Run with bench --site SITE execute nozom_pos.api.period_integration_readiness.inspect
"""
from __future__ import annotations

REQUIRED_COLLECTION_FIELDS = (
    'request_id', 'status', 'source_pos_invoice', 'consolidated_sales_invoice',
    'collecting_pos_opening_entry', 'collecting_cashier', 'payment_entry',
    'mode_of_payment', 'amount', 'currency',
)


def evaluate(snapshot):
    """Pure deterministic status classifier; does not infer accounting certification."""
    if not snapshot.get('app_installed'):
        return {'ready_for_integration_test': False, 'blockers': ['NOZOM_POS_NOT_INSTALLED']}
    blockers = []
    if not snapshot.get('collection_doctype'):
        blockers.append('COLLECTION_SCHEMA_NOT_MIGRATED')
    else:
        if snapshot.get('missing_collection_fields'):
            blockers.append('COLLECTION_SCHEMA_FIELDS_MISSING')
        if not snapshot.get('request_id_unique'):
            blockers.append('REQUEST_ID_DATABASE_UNIQUENESS_UNVERIFIED')
        if not snapshot.get('payment_entry_unique'):
            blockers.append('PAYMENT_ENTRY_DATABASE_UNIQUENESS_UNVERIFIED')
    if not snapshot.get('policy_fields_present'):
        blockers.append('POS_PROFILE_POLICY_FIELDS_NOT_MIGRATED')
    if not snapshot.get('accounting_methods_configured'):
        blockers.append('NO_PAYMENT_METHOD_ACCOUNTS_FOUND')
    if snapshot.get('invalid_sample_receipts'):
        blockers.append('EXISTING_COLLECTION_EVIDENCE_INCONSISTENT')
    return {'ready_for_integration_test': not blockers,
            'blockers': blockers,
            'accounting_posting_authorized': False,
            'live_collection_authorized': False,
            'note': 'Read-only readiness is NOT evidence of successful ERPNext GL posting or safe closing.'}


def _unique_column_indexes(frappe, field):
    """SHOW INDEX is metadata-only; never creates indexes."""
    rows = frappe.db.sql('SHOW INDEX FROM `tabNOZOM POS Collection`', as_dict=True)
    return any(str(r.get('Column_name')) == field and int(r.get('Non_unique', 1)) == 0
               for r in rows)


def inspect():
    """Run via bench execute on a TEST SITE only. Returns aggregated metadata only."""
    import frappe
    installed = set(frappe.get_installed_apps())
    snap = {'app_installed': 'nozom_pos' in installed,
            'collection_doctype': False, 'missing_collection_fields': [],
            'request_id_unique': False, 'payment_entry_unique': False,
            'policy_fields_present': False, 'accounting_methods_configured': False,
            'invalid_sample_receipts': False}
    snap['collection_doctype'] = bool(frappe.db.exists('DocType', 'NOZOM POS Collection'))
    if snap['collection_doctype']:
        meta = frappe.get_meta('NOZOM POS Collection')
        snap['missing_collection_fields'] = [f for f in REQUIRED_COLLECTION_FIELDS if not meta.has_field(f)]
        if not snap['missing_collection_fields']:
            snap['request_id_unique'] = _unique_column_indexes(frappe, 'request_id')
            snap['payment_entry_unique'] = _unique_column_indexes(frappe, 'payment_entry')
    profile_meta = frappe.get_meta('POS Profile')
    # Both custom policy flags from Stage 14, exact names from config checked locally.
    snap['policy_fields_present'] = all(profile_meta.has_field(f) for f in (
        'nozom_post_unpaid_on_closing', 'nozom_allow_previous_period_collections'))
    # Query configuration only, no account or business identity emitted.
    snap['accounting_methods_configured'] = bool(frappe.db.count('Mode of Payment Account'))
    # No customer or invoice details queried by this readiness probe.
    status = evaluate(snap)
    return {'diagnostic': 'NOZOM_POS_STAGE31_READ_ONLY',
            'schema_present': snap['collection_doctype'],
            'missing_collection_fields': snap['missing_collection_fields'],
            'request_id_unique': snap['request_id_unique'],
            'payment_entry_unique': snap['payment_entry_unique'],
            'policy_fields_present': snap['policy_fields_present'],
            'payment_method_accounts_exist': snap['accounting_methods_configured'],
            **status}

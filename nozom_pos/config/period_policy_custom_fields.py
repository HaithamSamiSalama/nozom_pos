"""App-owned POS period policy fields. Called by after_install/after_migrate only."""
from __future__ import annotations

FIELD_SPEC = {
    "POS Profile": [
        {"fieldname": "nozom_period_closing_section", "label": "NOZOM Period Closing", "fieldtype": "Section Break", "insert_after": "nozom_offline_admin_password", "collapsible": 0},
        {"fieldname": "nozom_post_unpaid_on_closing", "label": "Post Unpaid POS Invoices on Closing", "fieldtype": "Check", "default": "1", "insert_after": "nozom_period_closing_section", "description": "Unchecking does not defer completed supplies until the controlled posting integration is enabled."},
        {"fieldname": "nozom_allow_previous_period_collections", "label": "Allow Previous-Period POS Collections", "fieldtype": "Check", "default": "0", "insert_after": "nozom_post_unpaid_on_closing", "description": "Requires verified accounting ledger and permitted collection service; the posting service remains disabled by default."},
    ],
    "POS Opening Entry": [
        {"fieldname": "nozom_period_policy_snapshot", "label": "NOZOM Period Policy Snapshot", "fieldtype": "Long Text", "hidden": 1, "read_only": 1, "no_copy": 1, "insert_after": "nozom_opening_idempotency_key"},
    ],
}


def field_spec():
    """Return fresh copies so callers cannot mutate canonical field definitions."""
    return {dt: [dict(field) for field in fields] for dt, fields in FIELD_SPEC.items()}


def assert_schema_compatible(*, lookup):
    """Fail closed if a manually created field conflicts with app requirements.

    lookup(dt, fieldname) -> None or existing Custom Field-like mapping.
    Does not query or mutate Frappe itself.
    """
    for dt, fields in FIELD_SPEC.items():
        for desired in fields:
            found = lookup(dt, desired["fieldname"])
            if found is None:
                continue
            for key in ("fieldtype", "hidden", "read_only", "no_copy"):
                if key in desired and str(found.get(key, 0)) != str(desired[key]):
                    raise ValueError(f"POLICY_FIELD_CONFLICT:{dt}:{desired['fieldname']}:{key}")


def ensure_period_policy_custom_fields():
    """Idempotent schema provisioning at install/migrate, never at cashier runtime."""
    import frappe
    from frappe.custom.doctype.custom_field.custom_field import create_custom_fields

    def lookup(dt, fieldname):
        name = f"{dt}-{fieldname}"
        if frappe.db.exists("Custom Field", name):
            return frappe.db.get_value("Custom Field", name, ["fieldtype", "hidden", "read_only", "no_copy"], as_dict=True)
        if frappe.get_meta(dt).has_field(fieldname):
            raise ValueError(f"POLICY_FIELD_ALREADY_EXISTS:{name}")
        return None

    assert_schema_compatible(lookup=lookup)
    create_custom_fields(field_spec(), update=False)

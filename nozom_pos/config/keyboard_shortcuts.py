"""NOZOM POS keyboard profile configuration."""

import frappe
from frappe import _

ACTIONS = {
    "none": "None",
    "new_invoice": "New Invoice",
    "item_search": "Item Search",
    "select_customer": "Select Customer",
    "edit_quantity": "Edit Quantity",
    "edit_price": "Edit Price",
    "apply_discount": "Apply Discount",
    "hold_invoice": "Hold Invoice",
    "recall_invoice": "Recall Invoice",
    "cash_payment": "Cash Payment",
    "card_payment": "Card Payment",
    "payment_screen": "Payment Screen",
    "reprint_last_invoice": "Reprint Last Invoice",
}

DEFAULTS = {
    f"F{i}": action
    for i, action in enumerate(
        [a for a in ACTIONS if a != "none"], 1
    )
}

LABEL_TO_ACTION = {
    label: action for action, label in ACTIONS.items()
}

PREFIX = "nozom_pos_keyboard_"
ENABLED = PREFIX + "enabled"
SHOW_BAR = PREFIX + "show_bar"
DEPENDENCY = "eval:doc." + ENABLED + " == 1"


def profile_fields():
    fields = [
        {
            "fieldname": PREFIX + "section",
            "label": "Keyboard Shortcuts",
            "fieldtype": "Section Break",
            "insert_after": "nozom_offline_admin_password",
        },
        {
            "fieldname": ENABLED,
            "label": "Enable Keyboard Shortcuts",
            "fieldtype": "Check",
            "default": "0",
            "insert_after": PREFIX + "section",
        },
        {
            "fieldname": SHOW_BAR,
            "label": "Show Keyboard Shortcut Bar",
            "fieldtype": "Check",
            "default": "0",
            "depends_on": DEPENDENCY,
            "insert_after": ENABLED,
        },
    ]

    previous = SHOW_BAR

    for i in range(1, 13):
        if i == 7:
            fields.append({
                "fieldname": PREFIX + "column",
                "fieldtype": "Column Break",
                "insert_after": previous,
                "depends_on": DEPENDENCY,
            })
            previous = PREFIX + "column"

        key = f"F{i}"
        name = PREFIX + key.lower()

        fields.append({
            "fieldname": name,
            "label": key,
            "fieldtype": "Select",
            "options": "\n".join(ACTIONS.values()),
            "default": ACTIONS[DEFAULTS[key]],
            "insert_after": previous,
            "depends_on": DEPENDENCY,
            "mandatory_depends_on": DEPENDENCY,
            "translatable": 0,
        })

        previous = name

    return fields


def get_keyboard_config(doc):
    mapping = {}

    for key, default in DEFAULTS.items():
        value = doc.get(PREFIX + key.lower())

        if value is None or value == "":
            value = ACTIONS[default]

        mapping[key] = LABEL_TO_ACTION.get(value, "invalid")

    return {
        "enabled": doc.get(ENABLED) in (1, "1", True),
        "show_bar": doc.get(SHOW_BAR) in (1, "1", True),
        "mapping": mapping,
    }


def validate_keyboard_profile(doc, method=None):
    config = get_keyboard_config(doc)

    if not config["enabled"]:
        return

    seen = set()

    for key, action in config["mapping"].items():
        if action not in ACTIONS:
            frappe.throw(
                _("Invalid keyboard shortcut: {0}").format(key)
            )

        if action == "none":
            continue

        if action in seen:
            frappe.throw(
                _("Keyboard shortcut functions must be unique.")
            )

        seen.add(action)

"""Internal immutable collection attribution. No direct user write permissions.

Actual payment creation, locking and state transitions MUST be implemented as a
single trusted service transaction before activating this DocType in production.
"""
import frappe
from frappe.model.document import Document


class NOZOMPOSCollection(Document):
    def before_insert(self):
        # This DocType may only be created via the future audited service.
        if not getattr(frappe.flags, "nozom_pos_authorized_collection_write", False):
            frappe.throw("Collection records can only be created by the authorized service", frappe.PermissionError)

    def validate(self):
        if not getattr(frappe.flags, "nozom_pos_authorized_collection_write", False):
            frappe.throw("Collection records can only be changed by the authorized service", frappe.PermissionError)

    def on_trash(self):
        frappe.throw("Collection records cannot be deleted", frappe.PermissionError)

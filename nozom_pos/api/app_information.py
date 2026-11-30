"""Public-to-desk metadata for NOZOM POS app information modal."""

import frappe


@frappe.whitelist()
def get_pos_app_information():
    if frappe.session.user == 'Guest':
        frappe.throw('Login required', frappe.PermissionError)
    import nozom_pos

    return {
        'version': str(getattr(nozom_pos, '__version__', '') or '—'),
        'compatible': 'Frappe v16 / ERPNext v16',
        'website': 'https://www.nozom.cloud',
        'developer': 'NOZOM Cloud Solutions',
    }

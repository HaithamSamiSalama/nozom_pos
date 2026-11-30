frappe.provide("nozom_pos.offline");

/**
 * Stage 70 — Frappe model registry integrity for POS checkout.
 *
 * Proven installed semantics (frappe/public/js/frappe/form/save.js +
 * frappe/public/js/frappe/model/model.js):
 *
 *   check_mandatory → get_all_docs(frm.doc) → for each doc:
 *     is_docfield_mandatory(doc, df) &&
 *     !frappe.model.has_value(doc.doctype, doc.name, df.fieldname)
 *
 *   has_value(dt, dn, fn) reads ONLY:
 *     locals[dt] && locals[dt][dn] && locals[dt][dn][fn]
 *
 * Therefore assigning fields on a detached frm.doc object (common after
 * offline restore / reconnect / mixed online adds) does NOT satisfy
 * check_mandatory — even when frm.doc.apply_discount_on looks correct
 * in the console after the failure.
 *
 * This module re-attaches the working sale onto the native locals registry
 * without blind overwrite of unrelated registry docs, then writes financial
 * prep through that same object.
 */
nozom_pos.offline.model_integrity = (() => {
	function scrub(v) {
		if (v == null) return "";
		const s = String(v).trim();
		if (!s || s === "undefined" || s === "null" || s === "None") return "";
		return s;
	}

	function get_registered(doctype, name) {
		if (!doctype || !name) return null;
		if (typeof frappe?.model?.get_doc === "function") {
			return frappe.model.get_doc(doctype, name) || null;
		}
		if (typeof locals !== "undefined" && locals[doctype]) {
			return locals[doctype][name] || null;
		}
		return null;
	}

	/**
	 * True when frm.doc is the same object has_value will read.
	 */
	function frm_doc_is_registered(frm) {
		const doc = frm?.doc;
		if (!doc?.doctype || !doc.name) return false;
		const registered = get_registered(doc.doctype, doc.name);
		return Boolean(registered && registered === doc);
	}

	/**
	 * Ensure child table rows referenced by the parent are registered in locals
	 * under their doctype/name (native add_to_locals path).
	 */
	function ensure_children_registered(parent) {
		if (!parent || typeof frappe?.model?.add_to_locals !== "function") return;
		for (const key of Object.keys(parent)) {
			if (key.startsWith("__")) continue;
			const value = parent[key];
			if (!Array.isArray(value)) continue;
			for (const row of value) {
				if (!row || typeof row !== "object") continue;
				if (!row.doctype || !row.name) continue;
				if (!row.parent) row.parent = parent.name;
				if (!row.parenttype) row.parenttype = parent.doctype;
				if (!row.parentfield) row.parentfield = key;
				const existing = get_registered(row.doctype, row.name);
				if (!existing) {
					frappe.model.add_to_locals(row);
				} else if (existing !== row) {
					Object.assign(existing, row);
					const idx = value.indexOf(row);
					if (idx >= 0) value[idx] = existing;
				}
			}
		}
	}

	/**
	 * Make frm.doc the authoritative locals document for its doctype/name.
	 * Uses native add_to_locals / update_in_locals — never invents accounts,
	 * warehouses, prices, or a new checkout identity.
	 *
	 * Returns the canonical doc (also assigned to frm.doc).
	 */
	function ensure_canonical_frm_doc(frm) {
		const working = frm?.doc;
		if (!working?.doctype || !scrub(working.name)) {
			return working || null;
		}

		const doctype = working.doctype;
		const name = working.name;
		let registered = get_registered(doctype, name);

		if (!registered) {
			frappe.model.add_to_locals(working);
			registered = get_registered(doctype, name) || working;
		} else if (registered !== working) {
			// Merge working sale state into the registered locals object.
			if (typeof frappe.model.update_in_locals === "function") {
				frappe.model.update_in_locals(working);
				registered = get_registered(doctype, name) || registered;
			} else {
				Object.assign(registered, working);
				for (const key of Object.keys(working)) {
					if (Array.isArray(working[key])) {
						registered[key] = working[key];
					}
				}
			}
		}

		ensure_children_registered(registered);

		if (frm.doc !== registered) {
			frm.doc = registered;
		}

		return frm.doc;
	}

	/**
	 * Write a parent field onto the registered locals document so has_value sees it.
	 * Preserves an existing valid explicit Select value (e.g. Net Total).
	 */
	function set_parent_field(frm, fieldname, value) {
		const doc = ensure_canonical_frm_doc(frm);
		if (!doc) return null;
		const registered = get_registered(doc.doctype, doc.name) || doc;
		registered[fieldname] = value;
		if (doc !== registered) doc[fieldname] = value;
		if (frm.doc !== registered) frm.doc = registered;
		return value;
	}

	/**
	 * Diagnose divergence for tests / logging.
	 */
	function diagnose(frm, fieldname) {
		const doc = frm?.doc;
		if (!doc) {
			return { ok: false, reason: "no_doc" };
		}
		const registered = get_registered(doc.doctype, doc.name);
		const same = registered === doc;
		const doc_val = doc[fieldname];
		const loc_val = registered ? registered[fieldname] : undefined;
		const has =
			typeof frappe?.model?.has_value === "function"
				? frappe.model.has_value(doc.doctype, doc.name, fieldname)
				: !is_null?.(loc_val);
		return {
			ok: same && has,
			same_object: same,
			doc_value: doc_val,
			locals_value: loc_val,
			has_value: has,
			doctype: doc.doctype,
			name: doc.name,
		};
	}

	return {
		get_registered,
		frm_doc_is_registered,
		ensure_canonical_frm_doc,
		ensure_children_registered,
		set_parent_field,
		diagnose,
	};
})();

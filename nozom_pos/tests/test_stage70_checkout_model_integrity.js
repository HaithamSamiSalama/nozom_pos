#!/usr/bin/env node
/**
 * Stage 70 — Offline→Online checkout model integrity & safe retry (tests 01–20).
 *
 * Uses production modules + installed Frappe mandatory semantics:
 *   check_mandatory → has_value(dt,dn,fn) → locals[dt][dn][fn]
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");

const ROOT = path.resolve(__dirname, "..");
let passed = 0;
let failed = 0;

function check(id, name, cond) {
	if (cond) {
		passed += 1;
		console.log(`  OK  ${id} ${name}`);
	} else {
		failed += 1;
		console.log(`  FAIL ${id} ${name}`);
	}
}

function read(rel) {
	return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function load_script(rel, sandbox) {
	vm.runInNewContext(read(rel), sandbox, { filename: rel });
}

function almost(a, b, eps = 0.001) {
	return Math.abs(Number(a) - Number(b)) < eps;
}

function is_null(v) {
	if (v == null) return true;
	if (typeof v === "string" && !v.trim()) return true;
	return false;
}

function make_sandbox() {
	const memory = {
		checkout_attempts: new Map(),
		tx_queue: new Map(),
		active_cart: new Map(),
		meta: new Map(),
	};

	const locals = {};
	const docfield_list = {
		"POS Invoice": [
			{
				fieldname: "apply_discount_on",
				label: "Apply Discount On",
				fieldtype: "Select",
				reqd: 1,
				options: "\nGrand Total\nNet Total",
				default: "Grand Total",
				parent: "POS Invoice",
			},
			{
				fieldname: "customer",
				label: "Customer",
				fieldtype: "Link",
				reqd: 1,
				parent: "POS Invoice",
			},
		],
	};
	const docfield_copy = {};

	const sb = {
		console,
		Math,
		Number,
		String,
		Array,
		Object,
		Set,
		Map,
		JSON,
		Date,
		isFinite,
		parseInt,
		Boolean,
		Promise,
		setTimeout,
		clearTimeout,
		locals,
		is_null,
		crypto: { randomUUID: () => crypto.randomUUID() },
		navigator: { onLine: true, locks: null },
		localStorage: {
			_data: {},
			getItem(k) {
				return this._data[k] || null;
			},
			setItem(k, v) {
				this._data[k] = String(v);
			},
			removeItem(k) {
				delete this._data[k];
			},
		},
		window: {},
		flt: (v) => {
			const n = Number(v);
			return Number.isFinite(n) ? n : 0;
		},
		cint: (v) => parseInt(v, 10) || 0,
		cstr: (v) => (v == null ? "" : String(v)),
		__: (s, args) => {
			if (!args) return s;
			return String(s).replace(/\{(\d+)\}/g, (_, i) => args[i]);
		},
		frappe: {
			provide(ns) {
				const parts = ns.split(".");
				let cur = sb;
				for (const p of parts) {
					cur[p] = cur[p] || {};
					cur = cur[p];
				}
			},
			boot: { sitename: "haithamtrade.com", lang: "en" },
			session: { user: "cashier@example.com" },
			csrf_token: "test",
			msgprint() {},
			show_alert() {},
			validated: true,
			utils: {
				get_random: (n) => crypto.randomBytes(n).toString("hex").slice(0, n),
				eval: () => false,
			},
			datetime: { now_date: () => "2026-11-27" },
			meta: {
				docfield_list,
				docfield_copy,
				get_docfield(dt, field) {
					if (field === "apply_discount_on") {
						return {
							default: "Grand Total",
							reqd: 1,
							options: "\nGrand Total\nNet Total",
							label: "Apply Discount On",
							fieldtype: "Select",
							fieldname: "apply_discount_on",
						};
					}
					return { default: null, reqd: 0, fieldname: field };
				},
				get_docfield_copy(dt, name) {
					if (!docfield_copy[dt]) docfield_copy[dt] = {};
					if (!docfield_copy[dt][name]) {
						docfield_copy[dt][name] = {};
						for (const df of docfield_list[dt] || []) {
							docfield_copy[dt][name][df.fieldname] = { ...df };
						}
					}
					return docfield_copy[dt][name];
				},
				get_field(dt, fieldname) {
					const list = docfield_list[dt] || [];
					return list.find((d) => d.fieldname === fieldname) || null;
				},
				get_field_precision: () => 2,
			},
			model: {
				table_fields: ["Table", "Table MultiSelect"],
				get_doc(dt, dn) {
					return (locals[dt] && locals[dt][dn]) || null;
				},
				has_value(dt, dn, fn) {
					const val = locals[dt] && locals[dt][dn] && locals[dt][dn][fn];
					const df = sb.frappe.meta.get_docfield(dt, fn, dn);
					if (df && sb.frappe.model.table_fields.includes(df.fieldtype)) {
						return false;
					}
					return !is_null(val);
				},
				add_to_locals(doc) {
					if (!doc?.doctype) return;
					if (!locals[doc.doctype]) locals[doc.doctype] = {};
					locals[doc.doctype][doc.name] = doc;
					for (const key of Object.keys(doc)) {
						if (key.startsWith("__")) continue;
						const value = doc[key];
						if (!Array.isArray(value)) continue;
						for (const row of value) {
							if (row && typeof row === "object" && row.doctype && row.name) {
								if (!row.parent) row.parent = doc.name;
								sb.frappe.model.add_to_locals(row);
							}
						}
					}
				},
				update_in_locals(updated_doc) {
					const local = locals[updated_doc.doctype][updated_doc.name];
					for (const fieldname of Object.keys(updated_doc)) {
						local[fieldname] = updated_doc[fieldname];
					}
				},
				get_all_docs(doc) {
					const out = [doc];
					for (const key of Object.keys(doc)) {
						if (Array.isArray(doc[key])) {
							for (const row of doc[key]) {
								if (row && row.doctype) out.push(row);
							}
						}
					}
					return out;
				},
				set_value(dt, dn, fn, val) {
					if (!locals[dt]) locals[dt] = {};
					if (!locals[dt][dn]) locals[dt][dn] = { doctype: dt, name: dn };
					locals[dt][dn][fn] = val;
					return Promise.resolve();
				},
			},
			ui: {
				form: {
					check_mandatory(frm) {
						let has_errors = false;
						const lines = [];
						for (const doc of sb.frappe.model.get_all_docs(frm.doc)) {
							const fields_dict =
								sb.frappe.meta.get_docfield_copy(doc.doctype, doc.name) || {};
							for (const docfield of sb.frappe.meta.docfield_list[doc.doctype] || []) {
								const df = fields_dict[docfield.fieldname];
								if (!df) continue;
								if (!df.reqd && !df.mandatory_depends_on) continue;
								if (
									!!df.reqd &&
									!sb.frappe.model.has_value(doc.doctype, doc.name, df.fieldname)
								) {
									has_errors = true;
									lines.push(`${df.label} is required.`);
								}
							}
						}
						if (lines.length) {
							sb.frappe._last_mandatory = lines;
							sb.frappe.msgprint({ message: lines.join("\n") });
						}
						return !has_errors;
					},
				},
			},
			get_doc(dt, dn) {
				return sb.frappe.model.get_doc(dt, dn);
			},
			get_meta() {
				return { istable: 0 };
			},
		},
		erpnext: {
			PointOfSale: {
				get_invoice_total: (doc) => Number(doc.rounded_total) || Number(doc.grand_total) || 0,
			},
		},
		nozom_pos: { offline: {}, notify: () => {} },
		indexedDB: undefined,
	};
	sb.window = sb;
	sb.frappe.provide("nozom_pos.offline");

	sb.nozom_pos.offline.db = {
		DB_VERSION: 13,
		STORES: ["checkout_attempts", "tx_queue", "active_cart", "meta"],
		async open() {
			return this;
		},
		async get(store, id) {
			return memory[store]?.get(id) || null;
		},
		async put(store, record) {
			if (!memory[store]) memory[store] = new Map();
			memory[store].set(record.id, { ...record });
			return record;
		},
		async remove(store, id) {
			memory[store]?.delete(id);
		},
		async get_all(store) {
			return Array.from(memory[store]?.values() || []);
		},
		async clear(store) {
			memory[store]?.clear();
		},
		atomic_update(store, id, mutator) {
			return Promise.resolve().then(() => {
				const current = memory[store]?.get(id) || null;
				const next = mutator(current);
				if (next && next.__abort) return next;
				if (!memory[store]) memory[store] = new Map();
				if (next === null) {
					memory[store].delete(id);
					return { deleted: true, previous: current };
				}
				memory[store].set(id, { ...next });
				return { record: { ...next } };
			});
		},
		_memory: memory,
	};

	sb.nozom_pos.offline.cart = {
		async save() {
			return true;
		},
	};

	return sb;
}

function fixture_doc(overrides = {}) {
	return {
		doctype: "POS Invoice",
		docstatus: 0,
		is_return: 0,
		name: "new-pos-invoice-70",
		__islocal: 1,
		company: "Haitham Trade",
		pos_profile: "POS Profile",
		customer: "Walk-in Customer",
		customer_name: "Walk-in Customer",
		currency: "AED",
		conversion_rate: 1,
		selling_price_list: "Standard Selling",
		disable_rounded_total: 1,
		nozom_pos_opening_entry: "POS-OPEN-001",
		items: [
			{
				doctype: "POS Invoice Item",
				name: "row-a",
				item_code: "009988",
				item_name: "Item A",
				qty: 1,
				rate: 15,
				amount: 15,
				uom: "Nos",
				stock_uom: "Nos",
				conversion_factor: 1,
				price_list_rate: 15,
			},
			{
				doctype: "POS Invoice Item",
				name: "row-b",
				item_code: "0001",
				item_name: "Item B",
				qty: 2,
				rate: 10,
				amount: 20,
				uom: "Nos",
				stock_uom: "Nos",
				conversion_factor: 1,
				price_list_rate: 10,
			},
			{
				doctype: "POS Invoice Item",
				name: "row-c",
				item_code: "NR-P1-ITEM",
				item_name: "Item C",
				qty: 2,
				rate: 10,
				amount: 20,
				uom: "Nos",
				stock_uom: "Nos",
				conversion_factor: 1,
				price_list_rate: 10,
			},
		],
		taxes: [
			{
				doctype: "Sales Taxes and Charges",
				name: "tax-1",
				charge_type: "On Net Total",
				account_head: "VAT - HT",
				rate: 5,
				included_in_print_rate: 0,
			},
		],
		payments: [
			{
				doctype: "Sales Invoice Payment",
				name: "pay-1",
				mode_of_payment: "Cash",
				account: "Cash - HT",
				type: "Cash",
				amount: 57.75,
			},
		],
		...overrides,
	};
}

console.log("\n===== Stage 70 — model integrity & safe retry =====");

const init_py = read("__init__.py");
const mi_src = read("public/js/offline/model_integrity.js");
const totals_src = read("public/js/offline/totals.js");
const identity_src = read("public/js/offline/checkout_identity.js");
const controller_src = read("public/js/pos_controller.js");
const bundle_src = read("public/js/nozom_pos.bundle.js");

check(
	"01",
	"has_value / locals semantics documented in model_integrity",
	mi_src.includes("has_value") && mi_src.includes("locals[dt]")
);
check(
	"02",
	"bundle loads model_integrity before totals",
	bundle_src.indexOf("model_integrity.js") >= 0 &&
		bundle_src.indexOf("model_integrity.js") < bundle_src.indexOf("totals.js")
);
check(
	"03",
	"prepare_for_online_save calls ensure_canonical_frm_doc",
	totals_src.includes("ensure_canonical_frm_doc")
);
check(
	"04",
	"lock does not rewrite callback errors as lock errors",
	identity_src.includes("entered_callback") && identity_src.includes("if (entered_callback) throw e")
);
check(
	"05",
	"pre-dispatch MandatoryError stays PREPARED (no mark_rejected)",
	controller_src.includes("is_pre_dispatch_mandatory") &&
		controller_src.includes('exc_type === "MandatoryError"')
);
check(
	"06",
	"nested lock reentrancy via lock_depth",
	identity_src.includes("lock_depth") && identity_src.includes("lock_depth > 0")
);

const sb = make_sandbox();
load_script("public/js/offline/model_integrity.js", sb);
load_script("public/js/offline/totals.js", sb);
load_script("public/js/offline/checkout_identity.js", sb);

const mi = sb.nozom_pos.offline.model_integrity;
const totals = sb.nozom_pos.offline.totals;
const identity = sb.nozom_pos.offline.checkout_identity;
const ctx = {
	user: "cashier@example.com",
	company: "Haitham Trade",
	pos_profile: "POS Profile",
	pos_opening: "POS-OPEN-001",
};

function clear_locals() {
	Object.keys(sb.locals).forEach((k) => delete sb.locals[k]);
}

// --- Proof: prior prep fails when frm.doc ≠ locals ---
{
	const registered = fixture_doc({ apply_discount_on: "" });
	sb.frappe.model.add_to_locals(registered);
	const working = {
		...registered,
		items: registered.items.map((r) => ({ ...r })),
	};
	delete working.apply_discount_on;
	const frm = { doc: working };
	working.apply_discount_on = "Grand Total";
	const has = sb.frappe.model.has_value("POS Invoice", working.name, "apply_discount_on");
	check(
		"07",
		"PROOF: detached frm.doc assignment leaves has_value false",
		registered !== working && working.apply_discount_on === "Grand Total" && has === false
	);
	const mandatory_fail = !sb.frappe.ui.form.check_mandatory(frm);
	check(
		"08",
		"PROOF: check_mandatory fails on Apply Discount On with detached prep",
		mandatory_fail &&
			(sb.frappe._last_mandatory || []).some((l) => l.includes("Apply Discount On"))
	);
}

(async () => {
	clear_locals();
	const registered = fixture_doc({ apply_discount_on: "" });
	sb.frappe.model.add_to_locals(registered);
	const working = {
		...registered,
		items: registered.items.map((r) => ({ ...r })),
		taxes: registered.taxes.map((r) => ({ ...r })),
		payments: registered.payments.map((r) => ({ ...r })),
	};
	delete working.apply_discount_on;
	working.base_total = undefined;
	working.base_net_total = undefined;
	working.base_grand_total = undefined;
	const frm = { doc: working };
	totals.recalculate(frm);
	totals.prepare_for_online_save(frm);
	check("09", "canonical prep: frm.doc is registered locals object", mi.frm_doc_is_registered(frm) === true);
	check(
		"10",
		"canonical prep: has_value sees apply_discount_on",
		sb.frappe.model.has_value(frm.doc.doctype, frm.doc.name, "apply_discount_on") === true
	);
	check("11", "canonical prep: check_mandatory passes", sb.frappe.ui.form.check_mandatory(frm) === true);

	clear_locals();
	const net_doc = fixture_doc({ name: "new-pos-invoice-70-net", apply_discount_on: "Net Total" });
	sb.frappe.model.add_to_locals(net_doc);
	const frm_net = { doc: net_doc };
	totals.prepare_for_online_save(frm_net);
	check(
		"12",
		"explicit Net Total preserved through prep",
		frm_net.doc.apply_discount_on === "Net Total" &&
			sb.frappe.model.has_value(net_doc.doctype, net_doc.name, "apply_discount_on")
	);

	clear_locals();
	const qty_doc = fixture_doc({ name: "new-pos-invoice-70-qty", apply_discount_on: "Grand Total" });
	sb.frappe.model.add_to_locals(qty_doc);
	const frm_qty = { doc: qty_doc };
	totals.recalculate(frm_qty);
	totals.complete_financial_fields(frm_qty);
	frm_qty.doc.items[0].qty = 3;
	frm_qty.doc.items[0].amount = 45;
	delete frm_qty.doc.items[0].base_amount;
	delete frm_qty.doc.items[0].net_amount;
	delete frm_qty.doc.base_total;
	totals.recalculate(frm_qty);
	totals.prepare_for_online_save(frm_qty);
	check(
		"13",
		"after qty change derived fields refreshed (no stale base_amount)",
		almost(frm_qty.doc.items[0].base_amount, 45) && almost(frm_qty.doc.net_total, 85)
	);
	check(
		"14",
		"zeros preserved (discount_amount stays numeric zero)",
		Number(frm_qty.doc.discount_amount) === 0
	);
	check(
		"15",
		"customer / opening / payments survive prep",
		frm_qty.doc.customer === "Walk-in Customer" &&
			frm_qty.doc.nozom_pos_opening_entry === "POS-OPEN-001" &&
			(frm_qty.doc.payments || []).length === 1
	);

	clear_locals();
	const sale = fixture_doc({ name: "new-pos-invoice-70-retry", apply_discount_on: "Grand Total" });
	sb.frappe.model.add_to_locals(sale);
	const frm_sale = { doc: sale };
	totals.recalculate(frm_sale);
	totals.prepare_for_online_save(frm_sale);

	const prepared = await identity.ensure_for_checkout(frm_sale, ctx);
	check("16", "ensure_for_checkout yields PREPARED", prepared?.outcome === "PREPARED");

	const still = await identity.load(prepared.local_uuid);
	check(
		"17",
		"unchanged sale remains PREPARED for retry after model repair",
		still?.outcome === "PREPARED" && still.local_uuid === prepared.local_uuid
	);

	const again = await identity.ensure_for_checkout(frm_sale, ctx);
	check(
		"18",
		"retry reuses same identity (no remint)",
		again.local_uuid === prepared.local_uuid && again.idempotency_key === prepared.idempotency_key
	);

	// Nested lock: REJECTED while outer lock held must not wrap as lock error
	let nested_msg = "";
	try {
		await identity.with_cross_tab_lock(async () => {
			const boom = new Error("illegal nested transition test");
			boom.nozom_illegal_transition = true;
			boom.nozom_application_error = true;
			throw boom;
		});
	} catch (e) {
		nested_msg = String(e?.message || "");
		check(
			"19",
			"callback error not converted to lock error under with_cross_tab_lock",
			e?.nozom_illegal_transition === true &&
				!/Could not acquire checkout identity lock/.test(nested_msg)
		);
	}
	if (!nested_msg) {
		check("19", "callback error not converted to lock error under with_cross_tab_lock", false);
	}

	await identity.mark_rejected(prepared.local_uuid, { message: "server reject", local: false });
	const after_reject = await identity.load(prepared.local_uuid);
	let blocked = false;
	try {
		await identity.ensure_for_checkout(frm_sale, ctx);
	} catch (e) {
		blocked = /Correct the sale/.test(String(e?.message || ""));
	}
	check(
		"20",
		"REJECTED same fingerprint blocks remint; checkout_attempts preserved; no uncertain auto-retry",
		after_reject?.outcome === "REJECTED" &&
			blocked === true &&
			identity_src.includes('STORE = "checkout_attempts"') &&
			!controller_src.includes("auto_retry_uncertain") &&
			Number(init_py.match(/__version__\s*=\s*"16\.10\.(\d+)"/)?.[1] ?? -1) >= 33
	);

	console.log(`\nStage 70 results: ${passed} passed, ${failed} failed`);
	if (failed) process.exit(1);
})().catch((e) => {
	console.error(e);
	process.exit(1);
});

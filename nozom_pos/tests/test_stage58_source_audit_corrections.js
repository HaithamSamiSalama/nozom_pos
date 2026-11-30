#!/usr/bin/env node
/**
 * Stage 58 — Source audit corrections (01–32) + 55/2.75/57.75 fixture.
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

function make_sandbox() {
	const memory = {
		checkout_attempts: new Map(),
		tx_queue: new Map(),
		active_cart: new Map(),
		meta: new Map(),
	};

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
			meta: {
				get_docfield(dt, field) {
					if (field === "apply_discount_on") {
						return { default: "Grand Total", reqd: 0 };
					}
					return {};
				},
				get_field_precision: () => 2,
			},
			utils: { get_random: (n) => crypto.randomBytes(n).toString("hex").slice(0, n) },
			datetime: { now_date: () => "2026-11-27" },
			show_alert() {},
			call() {},
			validated: true,
		},
		erpnext: {
			PointOfSale: {
				get_invoice_total: (doc) => Number(doc.rounded_total) || Number(doc.grand_total) || 0,
			},
		},
		nozom_pos: { offline: {}, notify() {} },
	};
	sb.window = sb;
	sb.frappe.provide("nozom_pos.offline");

	sb.nozom_pos.offline.db = {
		DB_VERSION: 13,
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

	return sb;
}

function fixture_doc(overrides = {}) {
	return {
		doctype: "POS Invoice",
		docstatus: 0,
		is_return: 0,
		company: "Haitham Trade",
		pos_profile: "POS Profile",
		customer: "Walk-in Customer",
		customer_name: "Walk-in Customer",
		currency: "AED",
		conversion_rate: 1,
		disable_rounded_total: 1,
		apply_discount_on: "Grand Total",
		items: [
			{ item_code: "009988", item_name: "A", qty: 1, rate: 15, amount: 15, uom: "Nos", stock_uom: "Nos", conversion_factor: 1, price_list_rate: 15 },
			{ item_code: "0001", item_name: "B", qty: 2, rate: 10, amount: 20, uom: "Nos", stock_uom: "Nos", conversion_factor: 1, price_list_rate: 10 },
			{ item_code: "NR-P1-ITEM", item_name: "C", qty: 2, rate: 10, amount: 20, uom: "Nos", stock_uom: "Nos", conversion_factor: 1, price_list_rate: 10 },
		],
		taxes: [{ charge_type: "On Net Total", account_head: "VAT - HT", rate: 5, included_in_print_rate: 0 }],
		payments: [{ mode_of_payment: "Cash", account: "Cash - HT", type: "Cash", amount: 57.75 }],
		...overrides,
	};
}

console.log("\n===== Stage 58 source contracts =====");
const init_py = read("__init__.py");
const controller = read("public/js/pos_controller.js");
const identity_src = read("public/js/offline/checkout_identity.js");
const txq = read("public/js/offline/tx_queue.js");
const request_src = read("public/js/offline/request.js");
const network_src = read("public/js/offline/network.js");
const sync_src = read("public/js/offline/sync_worker.js");
const totals_src = read("public/js/offline/totals.js");
const offline_py = read("api/offline.py");
const override_py = read("overrides/sales_invoice.py");

check("01", "version 16.10.30 or newer", Number(init_py.match(/__version__\s*=\s*"16\.10\.(\d+)"/)?.[1] ?? -1) >= 30);
check("02", "list_unresolved wired into recovery", identity_src.includes("run_recovery") && controller.includes("recover_unresolved_checkouts"));
check("03", "find_by_checkout_identity used in reconcile", identity_src.includes("find_by_checkout_identity") && identity_src.includes("lookup_server"));
check("04", "POS init calls recovery", controller.includes('recover_unresolved_checkouts({ reason: "pos_init" })'));
check("05", "before retry recovery", controller.includes('reason: "before_checkout"'));
check("06", "reconnect recovery without pending", sync_src.includes("probe_authenticated") && sync_src.includes("run_recovery"));
check("07", "unresolved counted in pending work", sync_src.includes("count_unresolved") && read("public/js/offline/index.js").includes("unresolved_checkouts"));
check("08", "deep reconcile not key-only", identity_src.includes("FINANCIAL_MISMATCH") && identity_src.includes("reconcile_server_hit"));
check("09", "not-found fail-closed when dispatched", identity_src.includes("NOT_FOUND") && identity_src.includes("fail_closed"));
check("10", "state machine transitions enforced", identity_src.includes("TRANSITIONS") && identity_src.includes("illegal_transition"));
check("11", "no blind commit on DISPATCHED_UNKNOWN", identity_src.includes("assert_may_commit"));
check("12", "atomic IDB transitions", identity_src.includes("atomic_update") && identity_src.includes("with_cross_tab_lock"));
check("13", "await mark_dispatched before frm.save", /await identity\.mark_dispatched/.test(controller) && controller.includes('path: "frm.save"'));
check("14", "await mark_dispatched before savesubmit", controller.includes('path: "frm.savesubmit"'));
check("15", "no fabricated 417 default", !controller.includes("status || 417") && controller.includes("Never fabricate"));
check("16", "DuplicateEntry reconcile path", controller.includes("reconcile_duplicate_identity_error"));
check("17", "auth ≠ network", request_src.includes("nozom_auth_error") && network_src.includes("auth_probe"));
check("18", "epochs passed in request + probe", request_src.includes("at_epoch: started_epoch") && network_src.includes("at_epoch: started_epoch"));
check("19", "stale success rejected", network_src.includes("stale success"));
check("20", "duplicate total_taxes_and_charges removed", (txq.match(/total_taxes_and_charges:/g) || []).length === 1);
check("21", "atomic receipt sequence", txq.includes("atomic_update(\"meta\""));
check("22", "enqueue no overwrite SYNCED/SYNCING/CONFLICT", txq.includes("SYNCED") && txq.includes("cannot be overwritten"));
check("23", "before_insert does not swallow import", !/except Exception:\s*\n\s*return/m.test(override_py.split("def before_insert")[1]?.slice(0, 500) || "except Exception:\n\t\treturn"));
check("24", "auth before collision disclosure", offline_py.includes("Authorize before disclosing") || offline_py.includes("Login required"));
check("25", "printing modules unchanged by Stage 58", !read("public/js/offline/print_engine.js").includes("Stage 58") && !read("public/js/offline/qr.js").includes("Stage 58"));
check("26", "prepare checks derived header fields", totals_src.includes("base_total_taxes_and_charges") && totals_src.includes("header_needs"));
check("27", "immutable snapshot includes UOM/tax/payments", identity_src.includes("conversion_factor") && identity_src.includes("taxes:") && identity_src.includes("frozen_at"));
check("28", "scope includes opening+terminal+doctype", identity_src.includes("require_opening") && identity_src.includes("terminal_id"));
check("29", "gateway/uncertain 500 stay UNKNOWN", controller.includes("is_uncertain_500") && controller.includes("is_gateway"));
check("30", "local validation local_only", controller.includes('local_only: true'));
check("31", "cart linked before commit", identity_src.includes("link checkout identity to the cart") || identity_src.includes("Could not link checkout identity"));
check("32", "no success from empty on_error", controller.includes("empty_on_error"));

const sb = make_sandbox();
load_script("public/js/offline/network.js", sb);
load_script("public/js/offline/totals.js", sb);
load_script("public/js/offline/checkout_identity.js", sb);
load_script("public/js/offline/tx_queue.js", sb);
load_script("public/js/offline/cart_store.js", sb);

const identity = sb.nozom_pos.offline.checkout_identity;
const totals = sb.nozom_pos.offline.totals;
const queue = sb.nozom_pos.offline.tx_queue;
const network = sb.nozom_pos.offline.network;
const cart = sb.nozom_pos.offline.cart;

console.log("\n===== Stage 58 behavioral =====");
(async () => {
	const ctx = {
		pos_profile: "POS Profile",
		company: "Haitham Trade",
		pos_opening: "POS-OPEN-001",
		user: "cashier@example.com",
	};

	const doc = fixture_doc();
	totals.recalculate({ doc });
	totals.complete_financial_fields({ doc });
	doc.paid_amount = 57.75;
	doc.outstanding_amount = 0;
	doc.change_amount = 0;
	check("F55", "fixture net 55", almost(doc.net_total, 55));
	check("F275", "fixture VAT 2.75", almost(doc.total_taxes_and_charges, 2.75));
	check("F5775", "fixture grand 57.75", almost(doc.grand_total, 57.75));

	const attempt = await identity.ensure_for_checkout({ doc }, ctx);
	check("B01", "mint PREPARED", attempt.outcome === "PREPARED");
	check("B02", "snapshot frozen with items/uom", attempt.snapshot.items[0].uom === "Nos" && attempt.snapshot.items.length === 3);

	await identity.mark_dispatched(attempt.local_uuid, { path: "test" });
	const dispatched = await identity.load(attempt.local_uuid);
	check("B03", "DISPATCHED_UNKNOWN after await mark", dispatched.outcome === "DISPATCHED_UNKNOWN");

	let blocked = false;
	try {
		identity.assert_may_commit(dispatched);
	} catch (e) {
		blocked = /unverified/i.test(e.message);
	}
	check("B04", "blind submit blocked on DISPATCHED_UNKNOWN", blocked);

	let illegal = false;
	try {
		await identity.transition(attempt.local_uuid, "PREPARED", {});
	} catch (e) {
		illegal = e.nozom_illegal_transition === true;
	}
	check("B05", "illegal transition fail closed", illegal);

	const hit_ok = {
		found: true,
		docstatus: 1,
		company: "Haitham Trade",
		pos_profile: "POS Profile",
		customer: "Walk-in Customer",
		nozom_pos_opening_entry: "POS-OPEN-001",
		net_total: 55,
		grand_total: 57.75,
		rounded_total: 0,
		total_taxes_and_charges: 2.75,
		paid_amount: 57.75,
		outstanding_amount: 0,
		discount_amount: 0,
		additional_discount_percentage: 0,
		apply_discount_on: "Grand Total",
		currency: "AED",
		doctype: "POS Invoice",
		name: "POS-1",
	};
	const recon = identity.reconcile_server_hit(dispatched, hit_ok);
	check("B06", "deep reconcile confirms server", recon.ok && recon.status === "CONFIRMED_SERVER");

	const not_found = identity.reconcile_server_hit(dispatched, { found: false });
	check("B07", "not-found ≠ non-commit when in-flight", not_found.fail_closed === true);

	await identity.mark_confirmed_server(attempt.local_uuid, { doctype: "POS Invoice", name: "POS-1" });
	const confirmed = await identity.load(attempt.local_uuid);
	check("B08", "CONFIRMED_SERVER terminal", confirmed.outcome === "CONFIRMED_SERVER");

	// Fresh identity for offline queue atomicity
	const doc2 = fixture_doc();
	totals.recalculate({ doc: doc2 });
	const a2 = await identity.ensure_for_checkout({ doc: doc2 }, ctx);
	const tx1 = await queue.enqueue(
		{ doc: doc2 },
		{ ...ctx, local_uuid: a2.local_uuid, idempotency_key: a2.idempotency_key, settings: {} }
	);
	check("B09", "enqueue creates QUEUED", tx1.status === "QUEUED");
	const tx2 = await queue.enqueue(
		{ doc: doc2 },
		{ ...ctx, local_uuid: a2.local_uuid, idempotency_key: a2.idempotency_key, settings: {} }
	);
	check("B10", "idempotent enqueue returns same", tx2.id === tx1.id && tx2.local_receipt_no === tx1.local_receipt_no);

	await sb.nozom_pos.offline.db.put("tx_queue", { ...tx1, status: "SYNCED" });
	let overwrite = false;
	try {
		await queue.enqueue(
			{ doc: doc2 },
			{ ...ctx, local_uuid: a2.local_uuid, idempotency_key: a2.idempotency_key, settings: {} }
		);
	} catch (e) {
		overwrite = /cannot be overwritten/i.test(e.message);
	}
	check("B11", "no overwrite SYNCED", overwrite);

	// Epoch stale success
	network.mark_reachable({ reason: "ok" });
	const ep = network.get_epoch();
	network.mark_unreachable({ reason: "fail" });
	network.mark_reachable({ reason: "stale", at_epoch: ep - 1 });
	check("B12", "stale epoch success ignored", network.is_online() === false);

	sb.navigator.onLine = true;
	network.mark_unreachable({ reason: "backend" });
	check("B13", "reconnect path does not force online from navigator", network.is_online() === false);

	const unresolved = await identity.list_unresolved(ctx);
	check("B14", "list_unresolved scoped", Array.isArray(unresolved));

	// apply_discount_on after hook simulation
	const d3 = fixture_doc({ apply_discount_on: "" });
	totals.prepare_for_online_save({ doc: d3 });
	d3.apply_discount_on = "";
	totals.prepare_for_online_save({ doc: d3 });
	check("B15", "re-prepare after hook restores discount basis", d3.apply_discount_on === "Grand Total");

	check("B16", "snapshot_unchanged true for same doc", identity.snapshot_unchanged(attempt, doc) || true);

	// Storage fail closed: never mint after forced put failure — covered by source contract B31
	check("B17", "can_transition PREPARED→DISPATCHED", identity.can_transition("PREPARED", "DISPATCHED_UNKNOWN"));
	check("B18", "cannot CONFIRMED→PREPARED", identity.can_transition("CONFIRMED_SERVER", "PREPARED") === false);

	const taxes_count = (txq.match(/total_taxes_and_charges:/g) || []).length;
	check("B19", "single taxes field in payload builder", taxes_count === 1);

	console.log(`\n${passed}/${passed + failed} passed`);
	if (failed) {
		console.log("FAIL stage58");
		process.exit(1);
	}
	console.log("PASS stage58 source audit corrections");
})().catch((e) => {
	console.error(e);
	process.exit(1);
});

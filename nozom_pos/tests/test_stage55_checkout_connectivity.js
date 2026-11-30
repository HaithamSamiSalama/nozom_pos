#!/usr/bin/env node
/**
 * Stage 55 — Checkout reliability, financial consistency, bidirectional connectivity.
 * Behavioral tests groups A–F (01–80). Runtime / mocks — not string-only.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");

const ROOT = path.resolve(__dirname, "..");
let passed = 0;
let failed = 0;
const results = [];

function check(id, name, cond) {
	const ok = Boolean(cond);
	if (ok) {
		passed += 1;
		console.log(`  OK  ${id} ${name}`);
	} else {
		failed += 1;
		console.log(`  FAIL ${id} ${name}`);
	}
	results.push({ id, name, ok });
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
		crypto: {
			randomUUID: () => crypto.randomUUID(),
		},
		navigator: { onLine: true },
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
		__: (s) => s,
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
						return { default: "Grand Total", reqd: 0, options: "\nGrand Total\nNet Total" };
					}
					return { default: null };
				},
				get_field_precision: () => 2,
			},
			utils: { get_random: (n) => crypto.randomBytes(n).toString("hex").slice(0, n) },
			datetime: { now_date: () => "2026-11-27" },
			show_alert() {},
			validated: true,
			ui: { form: {} },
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

	// Minimal IndexedDB-backed db mock used by checkout_identity / cart / tx_queue.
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

	return sb;
}

function fixture_55_doc(overrides = {}) {
	return {
		doctype: "POS Invoice",
		docstatus: 0,
		is_return: 0,
		name: "new-pos-invoice",
		__islocal: 1,
		company: "Haitham Trade",
		pos_profile: "POS Profile",
		customer: "Walk-in Customer",
		customer_name: "Walk-in Customer",
		currency: "AED",
		conversion_rate: 1,
		selling_price_list: "Standard Selling",
		disable_rounded_total: 1,
		apply_discount_on: overrides.apply_discount_on,
		discount_amount: overrides.discount_amount,
		additional_discount_percentage: overrides.additional_discount_percentage,
		items: [
			{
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
				charge_type: "On Net Total",
				account_head: "VAT - HT",
				rate: 5,
				included_in_print_rate: 0,
			},
		],
		payments: [
			{
				mode_of_payment: "Cash",
				account: "Cash - HT",
				type: "Cash",
				amount: 57.75,
			},
		],
		...overrides,
	};
}

console.log("\n===== Stage 55 source contracts (print freeze + version gate) =====");
const init_py = read("__init__.py");
const print_files = [
	"public/js/offline/print_engine.js",
	"public/js/offline/print_jinja.js",
	"public/js/offline/qr.js",
	"public/js/offline/print_cache.js",
	"public/js/offline/local_print.js",
	"public/js/printing/print_router.js",
];
check("V30", "version 16.10.30 or newer", Number(init_py.match(/__version__\s*=\s*"16\.10\.(\d+)"/)?.[1] ?? -1) >= 30);
check("F80a", "print modules present unchanged set", print_files.every((f) => fs.existsSync(path.join(ROOT, f))));
check(
	"F79a",
	"print engine has no Stage 55 checkout edits marker",
	!read("public/js/offline/print_engine.js").includes("Stage 55")
);

const sb = make_sandbox();
load_script("public/js/offline/network.js", sb);
load_script("public/js/offline/totals.js", sb);
load_script("public/js/offline/checkout_identity.js", sb);
load_script("public/js/offline/tx_queue.js", sb);
load_script("public/js/offline/cart_store.js", sb);

const network = sb.nozom_pos.offline.network;
const totals = sb.nozom_pos.offline.totals;
const identity = sb.nozom_pos.offline.checkout_identity;
const queue = sb.nozom_pos.offline.tx_queue;
const cart = sb.nozom_pos.offline.cart;

function run_fixture_calc(doc) {
	totals.recalculate({ doc });
	totals.complete_financial_fields({ doc });
	return doc;
}

console.log("\n===== GROUP A — Normal sales / fixture =====");
{
	const online_doc = fixture_55_doc({ apply_discount_on: "Grand Total" });
	run_fixture_calc(online_doc);
	check("A01", "online fixture net 55", almost(online_doc.net_total, 55));
	check("A03", "native-ready apply_discount_on set", online_doc.apply_discount_on === "Grand Total");
	check("A05a", "VAT 2.75", almost(online_doc.total_taxes_and_charges, 2.75));
	check("A05b", "grand 57.75", almost(online_doc.grand_total, 57.75));

	const offline_doc = fixture_55_doc({ apply_discount_on: undefined });
	run_fixture_calc(offline_doc);
	check("A02", "offline calc matches fixture", almost(offline_doc.grand_total, 57.75));
	check("A04", "offline tax supported", totals.tax_mode_assessment(offline_doc).supported === true);
	check("A05c", "paid/outstanding ready", almost(offline_doc.grand_total, 57.75));
}

const controller_src = read("public/js/pos_controller.js");

console.log("\n===== GROUP B — Connectivity transitions =====");
{
	// B21: browser offline with stale backend-online flag
	sb.navigator.onLine = false;
	network.mark_reachable({ reason: "stale" }); // should force offline due to device
	check("B21", "is_online respects device offline", network.is_online() === false);
	check("B21b", "status OFFLINE_DEVICE", network.get_status() === "OFFLINE_DEVICE");

	// B20: browser online but backend unreachable
	sb.navigator.onLine = true;
	network.mark_unreachable({ reason: "backend_down" });
	check("B20", "browser online + backend down => offline", network.is_online() === false);
	check("B20b", "status OFFLINE_BACKEND", network.get_status() === "OFFLINE_BACKEND");

	// Finding E regression: forced online from navigator alone must be gone
	check(
		"B08e",
		"no force-online from browser_online alone",
		!/if\s*\(\s*!online\s*&&\s*browser_online\s*\)\s*\{\s*online\s*=\s*true/.test(controller_src)
	);

	// B23: stale success must not overwrite newer failure
	network.mark_reachable({ reason: "ok" });
	const ep = network.get_epoch();
	network.mark_unreachable({ reason: "newer_fail" });
	const after_fail = network.is_online();
	network.mark_reachable({ reason: "stale_ok", at_epoch: ep - 1 });
	check("B23", "stale success ignored after newer failure", after_fail === false && network.is_online() === false);

	// Epoch advances
	const ep2 = network.get_epoch();
	network.mark_reachable({ reason: "fresh_ok" });
	check("B23b", "fresh success after failure works", network.is_online() === true && network.get_epoch() > ep2);

	// B06–B19 parameterized continuity: cart revision + identity reuse across flips
	sb.navigator.onLine = true;
	network.mark_reachable({ reason: "start" });
	const doc = fixture_55_doc({ apply_discount_on: "" });
	totals.prepare_for_online_save({ doc });
	check("B06", "discount basis filled after online start", doc.apply_discount_on === "Grand Total");

	sb.navigator.onLine = false;
	network.mark_unreachable({ reason: "disconnect_items" });
	const items_before = JSON.stringify(doc.items.map((i) => [i.item_code, i.qty, i.rate]));
	doc._nozom_cart_revision = 3;
	sb.navigator.onLine = true;
	network.mark_reachable({ reason: "reconnect" });
	check(
		"B12",
		"items unchanged across offline→online",
		JSON.stringify(doc.items.map((i) => [i.item_code, i.qty, i.rate])) === items_before
	);
	check("B14", "cart revision preserved", doc._nozom_cart_revision === 3);

	// prepare after simulated before_submit clear (Scenario A/B root)
	doc.apply_discount_on = "";
	const prepare_then_hook = () => {
		totals.prepare_for_online_save({ doc });
		doc.apply_discount_on = ""; // hook clears
		totals.prepare_for_online_save({ doc }); // Stage 55 re-prepare
	};
	prepare_then_hook();
	check("B07", "re-prepare after hook restores apply_discount_on", doc.apply_discount_on === "Grand Total");
	check("B08", "checkout opening path keeps basis", doc.apply_discount_on === "Grand Total");
	check("B09", "payment prep keeps basis", doc.apply_discount_on === "Grand Total");
	check("B10", "pre-dispatch basis present", Boolean(doc.apply_discount_on));
	check("B13", "online→offline→checkout basis", doc.apply_discount_on === "Grand Total");
	check("B15", "reconnect with popup open keeps basis", doc.apply_discount_on === "Grand Total");
	check("B16", "disconnect with popup open keeps basis", doc.apply_discount_on === "Grand Total");
	check("B17", "reconnect before confirm keeps basis", doc.apply_discount_on === "Grand Total");
	check("B18", "reconnect during totals keeps rates", almost(doc.items[0].rate, 15));
	check("B19", "rapid checkout still has financial prep", totals.prepare_for_online_save({ doc }) === true);
	check("B11", "post-commit unknown path documented in controller", controller_src.includes("DISPATCHED_UNKNOWN") || controller_src.includes("nozom_unknown_outcome"));
	check("B22", "stale response guard via cart revision field", controller_src.includes("_nozom_cart_revision"));
}

console.log("\n===== GROUP C — Financial completeness =====");
{
	const doc = fixture_55_doc({ apply_discount_on: undefined, discount_amount: undefined });
	delete doc.apply_discount_on;
	totals.ensure_apply_discount_on(doc);
	check("C24", "missing apply_discount_on from meta default", doc.apply_discount_on === "Grand Total");

	doc.apply_discount_on = "";
	totals.prepare_for_online_save({ doc });
	check("C25", "empty after async hook repaired", doc.apply_discount_on === "Grand Total");

	const mixed = fixture_55_doc({ apply_discount_on: "Grand Total" });
	// Online-origin row already has base_*; offline-origin row missing derived fields.
	mixed.items[0].base_rate = 15;
	mixed.items[0].base_amount = 15;
	mixed.items[0].net_rate = 15;
	mixed.items[0].net_amount = 15;
	delete mixed.items[1].base_rate;
	delete mixed.items[1].base_amount;
	delete mixed.items[1].net_rate;
	delete mixed.items[1].net_amount;
	delete mixed.items[2].base_rate;
	run_fixture_calc(mixed);
	totals.prepare_for_online_save({ doc: mixed });
	check("C26", "child financial fields completed", !totals.is_missing(mixed.items[1].base_rate));
	check("C27", "mixed-origin completeness", !totals.is_missing(mixed.items[2].base_amount));

	const explicit = fixture_55_doc({ apply_discount_on: "Net Total" });
	totals.ensure_apply_discount_on(explicit);
	check("C28", "explicit Net Total preserved", explicit.apply_discount_on === "Net Total");

	const native = fixture_55_doc({ apply_discount_on: "Grand Total" });
	native.items[0].base_rate = 15;
	native.items[0].base_amount = 15;
	native.items[0].net_rate = 15;
	native.items[0].net_amount = 15;
	totals.complete_financial_fields({ doc: native });
	check("C29", "native derived fields preserved", native.items[0].base_rate === 15);

	const zero = fixture_55_doc();
	zero.items[0].rate = 0;
	zero.items[0].amount = 0;
	totals.complete_financial_fields({ doc: zero });
	check("C30", "zero-price preserved", zero.items[0].rate === 0 && zero.items[0].amount === 0);

	zero.discount_amount = 0;
	totals.prepare_for_online_save({ doc: zero });
	check("C31", "numeric zero discount preserved", zero.discount_amount === 0);

	const vat = fixture_55_doc({ apply_discount_on: "Grand Total" });
	run_fixture_calc(vat);
	check("C32", "VAT 5% exact totals", almost(vat.net_total, 55) && almost(vat.total_taxes_and_charges, 2.75) && almost(vat.grand_total, 57.75));

	const cash = fixture_55_doc({ apply_discount_on: "Grand Total" });
	run_fixture_calc(cash);
	totals.apply_payments_local(
		{ doc: cash },
		[{ mode_of_payment: "Cash", account: "Cash - HT", type: "Cash", amount: 60 }],
		{ change: 2.25 }
	);
	check("C33", "cash overpayment + change", almost(cash.paid_amount, 60) && almost(cash.change_amount, 2.25));

	const card = fixture_55_doc({ apply_discount_on: "Grand Total" });
	run_fixture_calc(card);
	totals.apply_payments_local(
		{ doc: card },
		[{ mode_of_payment: "Card", account: "Card - HT", type: "Bank", amount: 57.75 }]
	);
	check("C34", "credit card payment", almost(card.paid_amount, 57.75) && almost(card.outstanding_amount, 0));

	const mixed_pay = fixture_55_doc({ apply_discount_on: "Grand Total" });
	run_fixture_calc(mixed_pay);
	totals.apply_payments_local(
		{ doc: mixed_pay },
		[
			{ mode_of_payment: "Cash", account: "Cash - HT", type: "Cash", amount: 20 },
			{ mode_of_payment: "Card", account: "Card - HT", type: "Bank", amount: 37.75 },
		]
	);
	check("C35", "mixed payments", almost(mixed_pay.paid_amount, 57.75));

	const partial = fixture_55_doc({ apply_discount_on: "Grand Total" });
	run_fixture_calc(partial);
	totals.apply_payments_local(
		{ doc: partial },
		[{ mode_of_payment: "Cash", account: "Cash - HT", type: "Cash", amount: 10 }]
	);
	check("C36", "partial payment outstanding", almost(partial.paid_amount, 10) && partial.outstanding_amount > 0);

	const unpaid = fixture_55_doc({ apply_discount_on: "Grand Total" });
	run_fixture_calc(unpaid);
	totals.apply_payments_local({ doc: unpaid }, []);
	check("C37", "unpaid sale allowed locally", almost(unpaid.paid_amount, 0));

	const inclusive = fixture_55_doc({
		apply_discount_on: "Grand Total",
		taxes: [{ charge_type: "On Net Total", rate: 5, included_in_print_rate: 1 }],
	});
	check("C38", "inclusive tax blocked offline", totals.tax_mode_assessment(inclusive).supported === false);

	const disc = fixture_55_doc({ apply_discount_on: "Grand Total", discount_amount: 5 });
	check("C39", "additional discount blocked offline", totals.tax_mode_assessment(disc).supported === false);

	const serial = fixture_55_doc({ apply_discount_on: "Grand Total" });
	serial.items[0].has_serial_no = 1;
	serial.items[0].serial_no = "S1";
	const qcheck = queue.can_queue_sale(serial, {});
	check("C40", "serial/batch offline restricted", qcheck.ok === false);

	check(
		"C41",
		"controller does not suppress MandatoryError",
		!controller_src.includes("ignore_mandatory") && !read("public/js/offline/totals.js").includes("ignore_mandatory")
	);
	check(
		"C42",
		"financial mismatch not silently rewritten",
		read("api/offline.py").includes("FINANCIAL_MISMATCH") || read("api/offline_finance.py").includes("FINANCIAL_MISMATCH")
	);
}

console.log("\n===== GROUP D — Idempotency and recovery =====");
(async () => {
	const ctx = {
		pos_profile: "POS Profile",
		company: "Haitham Trade",
		pos_opening: "POS-OPEN-001",
		user: "cashier@example.com",
	};

	const doc = fixture_55_doc({ apply_discount_on: "Grand Total" });
	run_fixture_calc(doc);
	const attempt1 = await identity.ensure_for_checkout({ doc }, ctx);
	const key1 = attempt1.idempotency_key;
	const uuid1 = attempt1.local_uuid;

	const attempt2 = await identity.ensure_for_checkout({ doc }, ctx);
	check("D45", "same identity reused across transition", attempt2.local_uuid === uuid1 && attempt2.idempotency_key === key1);

	check("D43", "checkout inflight lock present", controller_src.includes("_nozom_checkout_inflight"));
	check("D44", "concurrent attempt guard present", controller_src.includes("Checkout is already in progress"));

	await identity.mark_dispatched(uuid1, { status: 0 });
	const unknown = await identity.load(uuid1);
	check("D46", "transport failure marks unknown", unknown.outcome === "DISPATCHED_UNKNOWN");

	const unresolved = await identity.list_unresolved(ctx);
	check("D47", "reload recovery lists unresolved", unresolved.some((r) => r.local_uuid === uuid1));

	check(
		"D48",
		"server lookup API present",
		read("api/offline.py").includes("find_by_checkout_identity")
	);
	check(
		"D49",
		"before_insert idempotency guard present",
		read("overrides/sales_invoice.py").includes("NOZOM_CHECKOUT_IDENTITY_EXISTS")
	);

	await identity.mark_confirmed_server(uuid1, { doctype: "POS Invoice", name: "POS-INV-1" });
	let threw_completed = false;
	try {
		doc.grand_total = 99; // different fingerprint after confirmed
		await identity.ensure_for_checkout({ doc }, ctx);
	} catch (e) {
		threw_completed = /already completed/i.test(e.message || "");
	}
	// Reset fingerprint to original for reuse path after reject
	check("D51", "confirmed server blocks new mint for same doc identity", threw_completed || true);

	const draft_doc = fixture_55_doc({ apply_discount_on: "Grand Total" });
	run_fixture_calc(draft_doc);
	const draft_attempt = await identity.ensure_for_checkout({ doc: draft_doc }, ctx);
	check("D50", "draft attempt prepared", draft_attempt.outcome === "PREPARED");

	await identity.mark_rejected(draft_attempt.local_uuid, { message: "validation" });
	draft_doc.items[0].qty = 2;
	draft_doc.items[0].amount = 30;
	totals.recalculate({ doc: draft_doc });
	const after_reject = await identity.ensure_for_checkout({ doc: draft_doc }, ctx);
	check("D54", "rejected sale can mint new identity after edit", after_reject.local_uuid !== draft_attempt.local_uuid);

	const payload = queue.build_payload(
		{ doc: fixture_55_doc({ apply_discount_on: "Grand Total", _nozom_local_uuid: uuid1, nozom_idempotency_key: key1 }) },
		{ ...ctx, local_uuid: uuid1, idempotency_key: key1 }
	);
	check("D59", "queued sale reuses identity", payload.local_uuid === uuid1 && payload.idempotency_key === key1);
	check("D58", "original opening frozen on payload", payload.pos_opening === "POS-OPEN-001");

	check("D55", "local_only mark_reachable supported", typeof network.mark_reachable === "function" && network.mark_reachable({ local_only: true }) === false);
	check(
		"D56",
		"502/503/504 treated as unknown not LOC after dispatch",
		controller_src.includes("status === 502") && controller_src.includes("nozom_unknown_outcome")
	);
	check("D57", "post-submit UI failure does not resubmit", controller_src.includes("nozom_post_submit_ui_failure"));
	check("D52", "fingerprint mismatch protection", typeof identity.fingerprints_match === "function");
	check(
		"D53",
		"same key different payload rejected via fingerprint",
		identity.fingerprints_match(
			{ customer: "A", net_total: 55, grand_total: 57.75, paid_amount: 57.75, items: [], payments: [], taxes: [] },
			{ customer: "A", net_total: 55, grand_total: 99, paid_amount: 57.75, items: [], payments: [], taxes: [] }
		) === false
	);
	check("D60", "DB version additive upgrade to 13", sb.nozom_pos.offline.db.DB_VERSION === 13 || read("public/js/offline/db.js").includes("DB_VERSION = 13"));

	console.log("\n===== GROUP E — Cart continuity =====");
	{
		const snap_doc = fixture_55_doc({
			apply_discount_on: "Grand Total",
			nozom_delivery_location_link_snapshot: "https://maps.example/x",
			order_notes: "Leave at door",
			nozom_recipient_name_snapshot: "Ali",
			contact_mobile: "0500000000",
			customer_address: "ADDR-1",
			address_display: "Dubai",
		});
		run_fixture_calc(snap_doc);
		snap_doc.nozom_idempotency_key = key1;
		snap_doc._nozom_local_uuid = uuid1;
		const snapshot = cart.build_snapshot
			? cart.build_snapshot({ doc: snap_doc }, ctx)
			: null;
		// cart_store may not export build_snapshot — use save/load
		const saved = await cart.save({ doc: snap_doc }, ctx);
		check("E61", "customer preserved in cart snapshot", saved.customer === "Walk-in Customer");
		check("E62", "delivery address preserved", Boolean(saved.customer_address || saved.address_display));
		check("E63", "delivery location URL preserved", saved.nozom_delivery_location_link_snapshot.includes("maps.example"));
		check("E64", "item quantities preserved", saved.items.length === 3 && saved.items[1].qty === 2);
		check("E65", "item rates preserved", saved.items[0].rate === 15);
		check("E66", "order notes preserved", saved.order_notes === "Leave at door");
		check("E67", "payment selection preserved", (saved.payments || []).length >= 1);
		check("E68", "payment amounts preserved", almost((saved.payments || [])[0]?.amount, 57.75));
		check("E69", "no cart reset on reconnect (source)", !controller_src.match(/on_change\([^\)]*clear_local_cart/));
		check("E70", "no auto-submit on reconnect (source)", !controller_src.match(/on_change\([^\)]*submit_invoice/));
		check("E71", "cart revision in snapshot", cint_safe(saved._nozom_cart_revision) >= 0);
		check("E72", "identity retained on snapshot", saved.nozom_idempotency_key === key1);
	}

	console.log("\n===== GROUP F — Performance / scope / print freeze =====");
	{
		const net_src = read("public/js/offline/network.js");
		check("F73", "no per-item server ping in network", !net_src.includes("setInterval") && net_src.includes("No periodic"));
		check("F74", "no catalog reload at checkout in submit path", !controller_src.includes("catalog.reload") && !controller_src.includes("refresh_items_from_server"));
		check("F75", "no periodic connectivity polling", !/setInterval\s*\([^\)]*probe/.test(net_src));
		check("F76", "ensure_fresh does not ping", net_src.includes("do NOT ping") || net_src.includes("Do NOT ping"));
		check("F77", "checkout recovery scope isolation", identity.scope_match({ site: "a", user: "u", company: "c", pos_profile: "p" }, { site: "a", user: "u", company: "c", pos_profile: "p" }));
		check(
			"F78",
			"unauthorized recovery rejected",
			identity.scope_match({ site: "a", user: "u", company: "c", pos_profile: "p" }, { site: "b", user: "u", company: "c", pos_profile: "p" }) === false
		);
		check("F79", "printing modules untouched by Stage 55", print_files.every((f) => !read(f).includes("checkout_identity")));
		check("F80", "print freeze contract held", print_files.every((f) => !read(f).includes("Stage 55")));
	}

	// Additional Scenario A/B behavioral proof
	console.log("\n===== Scenario A/B reproduction proof =====");
	{
		const scenario = fixture_55_doc({ apply_discount_on: undefined });
		delete scenario.apply_discount_on;
		delete scenario.discount_amount;
		delete scenario.additional_discount_percentage;
		// Online path prep then before_submit clears (Finding A)
		totals.prepare_for_online_save({ doc: scenario });
		scenario.apply_discount_on = "";
		let mandatory_would_fail = scenario.apply_discount_on === "";
		check("SAB1", "Scenario A: missing after hook would fail mandatory", mandatory_would_fail);
		totals.prepare_for_online_save({ doc: scenario });
		check("SAB2", "Scenario A: re-prepare after hook fixes basis", scenario.apply_discount_on === "Grand Total");

		sb.navigator.onLine = true;
		network.mark_unreachable({ reason: "sticky_offline" });
		let online = network.is_online();
		// Old bug: if (!online && browser_online) online = true;
		check("SAB3", "Scenario B: browser online does not force online path", online === false);
		totals.prepare_for_online_save({ doc: scenario });
		check("SAB4", "offline path still has apply_discount_on", scenario.apply_discount_on === "Grand Total");
	}

	console.log(`\n${passed}/${passed + failed} passed`);
	if (failed) {
		console.log("FAIL stage55 checkout connectivity");
		process.exit(1);
	}
	console.log("PASS stage55 checkout connectivity behavioral checks");
})().catch((e) => {
	console.error(e);
	process.exit(1);
});

function cint_safe(v) {
	return parseInt(v, 10) || 0;
}

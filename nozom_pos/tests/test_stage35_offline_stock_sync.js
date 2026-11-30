#!/usr/bin/env node
/**
 * Stage 35 / 16.10.35 — Offline stock validation, sync phone/order/SYNCED, status UI.
 * Run: node nozom_pos/tests/test_stage35_offline_stock_sync.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const results = [];

function cint(v) {
	const n = parseInt(v, 10);
	return Number.isFinite(n) ? n : 0;
}
function flt(v) {
	const n = parseFloat(v);
	return Number.isFinite(n) ? n : 0;
}

function check(name, ok, detail) {
	results.push({ name, ok: Boolean(ok), detail });
	console.log(ok ? "  OK" : "  FAIL", name, detail || "");
}

function read(rel) {
	return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function load_script(rel, sandbox) {
	vm.runInNewContext(read(rel), sandbox, { filename: rel });
}

function make_sandbox() {
	const idb = new Map();
	const sandbox = {
		frappe: {
			provide(ns) {
				const parts = String(ns).split(".");
				let cur = sandbox;
				for (const p of parts) {
					cur[p] = cur[p] || {};
					cur = cur[p];
				}
				return cur;
			},
			session: { user: "cashier@example.com" },
			boot: { sitename: "nozom.local", lang: "en" },
			utils: {
				icon: (n) => `<svg data-icon="${n}"></svg>`,
				escape_html: (v) => String(v ?? ""),
				get_random: (n) => "x".repeat(n || 10),
			},
		},
		cint,
		flt,
		cstr: (v) => (v == null ? "" : String(v)),
		__: (s, args) => {
			if (!args) return s;
			return String(s).replace(/\{(\d+)\}/g, (_, i) => String(args[i]));
		},
		console,
		window: null,
		globalThis: null,
		location: { hostname: "nozom.local" },
		crypto: { randomUUID: () => `uuid-${Date.now()}-${Math.random()}` },
		encodeURIComponent,
		Date,
		Map,
		Set,
		Promise,
		Object,
		Math,
	};
	sandbox.window = sandbox;
	sandbox.globalThis = sandbox;
	sandbox.nozom_pos = { offline: {} };
	sandbox.nozom_pos.offline.db = {
		async put(store, row) {
			idb.set(`${store}:${row.id}`, JSON.parse(JSON.stringify(row)));
		},
		async get_all(store) {
			const out = [];
			for (const [k, v] of idb.entries()) {
				if (k.startsWith(store + ":")) out.push(JSON.parse(JSON.stringify(v)));
			}
			return out;
		},
		async get(store, id) {
			const v = idb.get(`${store}:${id}`);
			return v ? JSON.parse(JSON.stringify(v)) : null;
		},
	};
	sandbox.nozom_pos.offline.network = { is_online: () => true };
	sandbox.__idb = idb;
	return sandbox;
}

(async () => {
	const volatile_py = read("api/volatile.py");
	const catalog_py = read("api/catalog.py");
	const offline_py = read("api/offline.py");
	const stock_js = read("public/js/offline/volatile_stock.js");
	const boot_js = read("public/js/offline/offline_boot.js");
	const cust_js = read("public/js/offline/customer_store.js");
	const sync_js = read("public/js/offline/sync_worker.js");
	const status_js = read("public/js/offline/status_ui.js");
	const index_js = read("public/js/offline/index.js");
	const scss = read("public/scss/nozom_pos.bundle.scss");
	const init = read("__init__.py");
	const ar = read("translations/ar.csv");
	const controller = read("public/js/pos_controller.js");

	check("1 version 16.10.35", /__version__\s*=\s*"16\.10\.35"/.test(init));
	check(
		"2 volatile available incl reservations",
		volatile_py.includes("reserved_stock") &&
			volatile_py.includes("get_pos_reserved_qty_map") &&
			volatile_py.includes("available_qty")
	);
	check(
		"3 catalog stock uses available",
		catalog_py.includes("reserved_stock") && catalog_py.includes("get_pos_reserved_qty_map")
	);
	check(
		"4 phone permanent validation tokens",
		offline_py.includes("not a valid phone") || offline_py.includes("invalid phone")
	);
	check("5 local stock check helper", stock_js.includes("check_local_availability"));
	check("6 pending idempotent", stock_js.includes("Duplicate offline event"));
	check("7 Offline Ready requires stock", boot_js.includes("missing_stock"));
	check("8 Stage 74 pricing gate preserved", boot_js.includes("pricing_policy_expired"));
	check("9 client phone validate", cust_js.includes("assert_valid_optional_phone"));
	check("10 phone scrub requeue", cust_js.includes("scrub_phone_and_requeue"));
	check("11 permanent exclude list_ready", cust_js.includes("is_permanent_failure"));
	check(
		"12 sync order Customers→Addresses→Invoices",
		sync_js.includes("flush_customers") &&
			sync_js.includes("flush_addresses") &&
			/flush_customers[\s\S]*flush_addresses[\s\S]*list_ready/.test(sync_js)
	);
	check("13 scrub invalid phone in flush", sync_js.includes("Invalid phone removed"));
	check(
		"14 false SYNCED fixed in status counts",
		index_js.includes("cust_counts") && index_js.includes("addr_counts")
	);
	check(
		"15 compact ready icon",
		status_js.includes("es-solid-success") && status_js.includes("is-compact")
	);
	check(
		"16 preparing/not-ready icons",
		status_js.includes("es-solid-alert-circle") && status_js.includes("es-solid-close-circle")
	);
	check("17 gold refresh arrow", scss.includes("#c9a227"));
	check("18 hover last sync date/hour/minute", status_js.includes("getMinutes()"));
	check("19 offline stock validate on cart", controller.includes("check_local_stock_availability"));
	check("20 offline checkout stock gate", controller.includes("validate_offline_cart_stock"));
	check("21 AR stock missing", ar.includes("بيانات المخزون دون اتصال غير موجودة"));
	check("22 AR invalid phone", ar.includes("ليس رقم هاتف صالحًا"));

	// Behavioral: volatile local availability + pending
	const sb = make_sandbox();
	load_script("public/js/offline/volatile_stock.js", sb);
	const stock = sb.nozom_pos.offline.volatile_stock;
	const parts = {
		site: "nozom.local",
		user: "cashier@example.com",
		company: "CO",
		pos_profile: "POS",
		warehouse: "WH",
	};
	await stock.apply_server_rows(
		[
			{
				item_code: "SP0001",
				actual_qty: 5,
				available_qty: 5,
				bin_actual_qty: 10,
				reserved_qty: 3,
				pos_reserved_qty: 2,
				is_stock_item: 1,
				stock_uom: "Nos",
			},
		],
		parts,
		{ observed_at: new Date().toISOString(), source: "test" }
	);
	const baseline = stock.get("SP0001", parts);
	check("23 baseline uses available qty", flt(baseline.server_actual_qty) === 5, baseline);
	check("24 has_observations true", stock.has_observations() === true);

	const ok_add = stock.check_local_availability({
		item_code: "SP0001",
		stock_qty_needed: 2,
		warehouse: "WH",
		parts_in: parts,
		is_stock_item: 1,
	});
	check("25 local validate allows available", ok_add.ok === true, ok_add);

	const deny = stock.check_local_availability({
		item_code: "SP0001",
		stock_qty_needed: 9,
		warehouse: "WH",
		parts_in: parts,
		is_stock_item: 1,
	});
	check("26 local validate blocks oversell", deny.ok === false && deny.reason === "insufficient", deny);

	await stock.apply_pending_effect({
		item_code: "SP0001",
		stock_qty_delta: -3,
		invoice_id: "LOC-1",
		parts_in: parts,
	});
	const after_pending = stock.get("SP0001", parts);
	check(
		"27 pending deducts estimated",
		after_pending.is_estimated === true && flt(after_pending.estimated_qty) === 2,
		after_pending
	);
	await stock.apply_pending_effect({
		item_code: "SP0001",
		stock_qty_delta: -3,
		invoice_id: "LOC-1",
		parts_in: parts,
	});
	const after_dup = stock.get("SP0001", parts);
	check(
		"28 no double-deduct same invoice",
		flt(after_dup.estimated_qty) === 2 && flt(after_dup.pending_effect_qty) === -3,
		after_dup
	);

	const after_sale_check = stock.check_local_availability({
		item_code: "SP0001",
		stock_qty_needed: 3,
		warehouse: "WH",
		parts_in: parts,
		is_stock_item: 1,
	});
	check(
		"29 estimated blocks further oversell",
		after_sale_check.ok === false,
		after_sale_check
	);

	await stock.reconcile_invoice("LOC-1", parts, { posting_confirmed: true });
	const after_recon = stock.get("SP0001", parts);
	check(
		"30 reconcile clears pending after sync posting",
		flt(after_recon.pending_effect_qty) === 0 && after_recon.is_estimated === false,
		after_recon
	);

	const no_data = stock.check_local_availability({
		item_code: "MISSING",
		stock_qty_needed: 1,
		warehouse: "WH",
		parts_in: parts,
		is_stock_item: 1,
	});
	check("31 missing stock data fail-closed", no_data.ok === false && no_data.reason === "no_stock_data");

	const neg_ok = stock.check_local_availability({
		item_code: "SP0001",
		stock_qty_needed: 100,
		warehouse: "WH",
		parts_in: parts,
		allow_negative_stock: true,
		is_stock_item: 1,
	});
	check("32 negative stock allowed bypass", neg_ok.ok === true);

	// Behavioral: phone validate + permanent failure + counts (false SYNCED fix surface)
	const sb2 = make_sandbox();
	// Minimal stubs used by customer_store
	sb2.nozom_pos.offline.memory_customers = {
		upsert_customer() {},
		remove_customer() {},
	};
	load_script("public/js/offline/customer_store.js", sb2);
	const store = sb2.nozom_pos.offline.customer_store;

	check("33 empty phone valid", store.is_valid_phone("") === true);
	check("34 digits phone valid regex", store.is_valid_phone("0501234567") === true);
	check("35 garbage phone invalid", store.is_valid_phone("abc!!") === false);

	let threw = false;
	try {
		await store.create_local("POS", { customer_name: "Bad", mobile_no: "not-a-phone!!!" });
	} catch (e) {
		threw = Boolean(e?.nozom_phone_invalid || /valid Phone/i.test(String(e.message || e)));
	}
	check("36 create_local blocks invalid phone", threw);

	const good = await store.create_local("POS", {
		customer_name: "Good",
		mobile_no: "0501112233",
	});
	check("37 create_local accepts valid optional phone", Boolean(good?.name));

	const no_phone = await store.create_local("POS", { customer_name: "Cash-ish" });
	check("38 create_local allows empty phone", Boolean(no_phone?.name));

	// Inject permanent FAILED/CONFLICT row and ensure list_ready excludes it
	await sb2.nozom_pos.offline.db.put("customer_queue", {
		id: "perm-1",
		local_customer_id: "LOC-CUST-perm",
		pos_profile: "POS",
		status: "FAILED",
		error_code: "VALIDATION_FAILED",
		permanent: true,
		payload: { mobile_no: "x" },
		created_at: "2026-01-01T00:00:00.000Z",
	});
	await sb2.nozom_pos.offline.db.put("customer_queue", {
		id: "retry-1",
		local_customer_id: "LOC-CUST-retry",
		pos_profile: "POS",
		status: "FAILED",
		payload: { mobile_no: "0509998877" },
		created_at: "2026-01-01T00:00:01.000Z",
	});
	const ready = await store.list_ready(50);
	check(
		"39 permanent validation excluded from retries",
		ready.every((r) => r.id !== "perm-1") && ready.some((r) => r.id === "retry-1"),
		ready.map((r) => r.id)
	);

	const counts = await store.counts();
	check(
		"40 customer counts expose pending deps",
		cint(counts.queued) + cint(counts.failed) + cint(counts.conflicts) > 0,
		counts
	);

	// Scrub invalid phone preserves id + idempotency
	await sb2.nozom_pos.offline.db.put("customer_queue", {
		id: "scrub-1",
		local_customer_id: "LOC-CUST-scrub",
		pos_profile: "POS",
		status: "CONFLICT",
		error_code: "VALIDATION_FAILED",
		idempotency_key: "cust:POS:LOC-CUST-scrub",
		payload: { mobile_no: "@@@bad@@@", customer_name: "Scrub" },
		created_at: "2026-01-01T00:00:02.000Z",
	});
	const scrub = await store.scrub_phone_and_requeue(
		await sb2.nozom_pos.offline.db.get("customer_queue", "scrub-1")
	);
	const scrubbed_row = await sb2.nozom_pos.offline.db.get("customer_queue", "scrub-1");
	check("41 scrub removes invalid phone", scrub.scrubbed === true);
	check(
		"42 scrub preserves identity/idempotency and requeues",
		scrubbed_row.status === "QUEUED" &&
			scrubbed_row.idempotency_key === "cust:POS:LOC-CUST-scrub" &&
			scrubbed_row.payload.mobile_no === "",
		scrubbed_row
	);

	const failed = results.filter((r) => !r.ok);
	console.log(`\n${results.length - failed.length}/${results.length} passed`);
	if (failed.length) {
		failed.forEach((f) => console.error("-", f.name, f.detail || ""));
		process.exit(1);
	}
	console.log("PASS stage35 offline stock/sync/status checks");
})().catch((e) => {
	console.error(e);
	process.exit(1);
});

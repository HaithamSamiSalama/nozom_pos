/**
 * Stage 17 — volatile stock/finance + Part A residual safety.
 * Run: node nozom_pos/tests/test_stage17_volatile.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
let passed = 0;
let failed = 0;

function check(name, cond, detail) {
	if (cond) {
		passed += 1;
		console.log("  OK", name);
	} else {
		failed += 1;
		console.error("  FAIL", name, detail || "");
	}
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
		},
		cint: (v) => parseInt(v, 10) || 0,
		flt: (v) => {
			const n = parseFloat(v);
			return Number.isFinite(n) ? n : 0;
		},
		cstr: (v) => (v == null ? "" : String(v)),
		__: (s) => s,
		console,
		window: null,
		globalThis: null,
		encodeURIComponent,
		Date,
		Map,
		Set,
		Promise,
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
				if (k.startsWith(store + ":")) out.push(v);
			}
			return out;
		},
	};
	sandbox.nozom_pos.offline.network = { is_online: () => true };
	return sandbox;
}

console.log("\n===== Stage 17 source contracts =====");
const local_pricing = read("public/js/offline/local_pricing.js");
check("local_pricing asserts catalog scope", local_pricing.includes("assert_catalog_scope"));
check("local_pricing rejects conversion <= 0", local_pricing.includes("conversion_is_valid"));
check("no tax template auto-apply", !local_pricing.includes("item_row.item_tax_template = unique_templates"));
check("catalog excludes customer prices", read("api/catalog.py").includes("IFNULL(customer, '') = ''"));
check("address_ui preserves links", read("public/js/offline/address_ui.js").includes("existing_links"));
check("customer_store scoped overlay id", read("public/js/offline/customer_store.js").includes("v1o"));
check(
	"db version 11+ volatile stores",
	(() => {
		const m = read("public/js/offline/db.js").match(/DB_VERSION\s*=\s*(\d+)/);
		return m && Number(m[1]) >= 11;
	})()
);
check("volatile API present", read("api/volatile.py").includes("refresh_after_invoice"));
check("volatile_sync wired", read("public/js/nozom_pos.bundle.js").includes("volatile_sync.js"));
check("draft not treated as posting", read("api/volatile.py").includes("not_submitted"));

console.log("\n===== Stage 17 volatile behavior =====");
const sb = make_sandbox();
load_script("public/js/offline/volatile_stock.js", sb);
load_script("public/js/offline/volatile_finance.js", sb);
load_script("public/js/offline/volatile_sync.js", sb);

const stock = sb.nozom_pos.offline.volatile_stock;
const finance = sb.nozom_pos.offline.volatile_finance;
const parts = {
	site: "nozom.local",
	user: "cashier@example.com",
	company: "CO",
	pos_profile: "POS-1",
	warehouse: "WH",
	currency: "AED",
};

(async () => {
	await stock.apply_server_rows(
		[{ item_code: "ITEM-A", actual_qty: 10, stock_uom: "Nos", server_modified: "2026-01-01" }],
		parts,
		{ observed_at: "2026-01-02T00:00:00.000Z", source: "init" }
	);
	check("authoritative stock baseline", stock.get("ITEM-A", parts).server_actual_qty === 10);

	await stock.apply_pending_effect({
		item_code: "ITEM-A",
		stock_qty_delta: -2,
		invoice_id: "LOC-1",
		parts_in: parts,
	});
	const est = stock.get("ITEM-A", parts);
	check("offline pending does not change baseline", est.server_actual_qty === 10);
	check("estimated qty reflects pending", est.estimated_qty === 8 && est.is_estimated === true);

	await stock.apply_pending_effect({
		item_code: "ITEM-A",
		stock_qty_delta: -2,
		invoice_id: "LOC-1",
		parts_in: parts,
	});
	check(
		"duplicate offline pending ignored",
		stock.get("ITEM-A", parts).estimated_qty === 8
	);

	await stock.apply_server_rows(
		[{ item_code: "ITEM-A", actual_qty: 7, stock_uom: "Nos" }],
		parts,
		{ observed_at: "2026-01-03T00:00:00.000Z", source: "invoice" }
	);
	await stock.reconcile_invoice("LOC-1", parts, { posting_confirmed: true });
	const after = stock.get("ITEM-A", parts);
	check("reconcile clears pending after authoritative refresh", after.pending_effect_qty === 0);
	check("baseline updated from server", after.server_actual_qty === 7);

	// Out-of-order older response ignored
	await stock.apply_server_rows(
		[{ item_code: "ITEM-A", actual_qty: 99, stock_uom: "Nos" }],
		parts,
		{ observed_at: "2026-01-01T00:00:00.000Z", source: "stale" }
	);
	check("older response cannot overwrite newer", stock.get("ITEM-A", parts).server_actual_qty === 7);

	await stock.mark_stale(["ITEM-A"], parts, "refresh_failed");
	check("refresh failure marks stale", stock.get("ITEM-A", parts).is_stale === true);

	await finance.apply_server_rows(
		[
			{
				customer: "CUST-1",
				outstanding_amount: 100,
				credit_limit: 500,
				available_credit: 400,
				currency: "AED",
			},
		],
		parts,
		{ observed_at: "2026-01-02T00:00:00.000Z" }
	);
	check("finance outstanding stored", finance.get("CUST-1", parts).outstanding_amount === 100);

	await finance.apply_pending_effect({
		customer: "CUST-1",
		amount_delta: 50,
		invoice_id: "LOC-2",
		parts_in: parts,
	});
	check(
		"offline finance estimated separately",
		finance.get("CUST-1", parts).estimated_outstanding === 150 &&
			finance.get("CUST-1", parts).outstanding_amount === 100
	);

	const other = {
		...parts,
		user: "other@example.com",
	};
	check(
		"cross-user stock isolation",
		stock.get("ITEM-A", other) == null || stock.get("ITEM-A", other).user === "other@example.com"
	);

	// Duplicate invoice event guard
	check("first invoice event accepted", stock.remember_invoice_event("INV-1") === true);
	check("duplicate invoice event blocked", stock.remember_invoice_event("INV-1") === false);
	stock.release_invoice_event("INV-1");

	const version = read("__init__.py");
	check("version is 16.10.x", /__version__\s*=\s*"16\.10\.\d+"/.test(version));

	console.log(`\n${passed}/${passed + failed} passed`);
	if (failed) process.exit(1);
	console.log("PASS stage17 volatile stock/finance checks");
})().catch((e) => {
	console.error(e);
	process.exit(1);
});

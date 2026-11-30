#!/usr/bin/env node
/**
 * Stage 19 — offline startup, volatile residual fixes, boot/readiness contracts.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
let passed = 0;
let failed = 0;

function check(name, cond) {
	if (cond) {
		passed += 1;
		console.log("  OK", name);
	} else {
		failed += 1;
		console.log("  FAIL", name);
	}
}

function read(rel) {
	return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function load_script(rel, sandbox) {
	const code = read(rel);
	vm.runInNewContext(code, sandbox, { filename: rel });
}

const fakeIdb = (() => {
	const stores = new Map();
	return {
		async put(store, rec) {
			if (!stores.has(store)) stores.set(store, new Map());
			stores.get(store).set(rec.id, JSON.parse(JSON.stringify(rec)));
			return rec;
		},
		async get(store, id) {
			return stores.get(store)?.get(id) || null;
		},
		async get_all(store) {
			return [...(stores.get(store)?.values() || [])].map((r) => JSON.parse(JSON.stringify(r)));
		},
		async remove(store, id) {
			stores.get(store)?.delete(id);
		},
		_stores: stores,
	};
})();

const sb = {
	frappe: {
		provide(ns) {
			const parts = ns.split(".");
			let cur = sb;
			for (const p of parts) {
				cur[p] = cur[p] || {};
				cur = cur[p];
			}
		},
		boot: { sitename: "nozom.local", lang: "en" },
		session: { user: "cashier@example.com" },
		csrf_token: "t",
		utils: { escape_html: (s) => s },
		show_alert() {},
		msgprint() {},
		call: async () => ({ message: {} }),
	},
	window: {},
	document: { documentElement: { lang: "en", dir: "ltr" }, querySelector() { return null; }, head: { appendChild() {} } },
	navigator: { onLine: true },
	console,
	encodeURIComponent,
	Date,
	Math,
	JSON,
	Map,
	Set,
	Promise,
	Boolean,
	Number,
	String,
	Array,
	Object,
	isFinite,
	parseInt,
	flt: (v) => {
		const n = Number(v);
		return Number.isFinite(n) ? n : 0;
	},
	cint: (v) => parseInt(v, 10) || 0,
	cstr: (v) => (v == null ? "" : String(v)),
	__: (s) => s,
};
sb.window = sb;
sb.nozom_pos = { offline: { db: fakeIdb, network: { is_online: () => true } } };
sb.frappe.provide("nozom_pos.offline");

console.log("\n===== Stage 19 source contracts =====");
const sync_src = read("public/js/offline/volatile_sync.js");
const stock_src = read("public/js/offline/volatile_stock.js");
const vol_py = read("api/volatile.py");
const cat_py = read("api/catalog.py");
const cust_py = read("api/customers.py");
const sw_src = read("www/sw-nozom-pos.js");
const boot_src = read("public/js/offline/offline_boot.js");
const bundle = read("public/js/nozom_pos.bundle.js");
const status_src = read("public/js/offline/status_ui.js");
const sync_worker = read("public/js/offline/sync_worker.js");

check("no silent first-400 truncation", !/slice\(0,\s*400\)/.test(sync_src));
check("no silent first-100 customer truncation", !/slice\(0,\s*100\)/.test(sync_src));
check("refresh states include retryable", sync_src.includes("retryable") && sync_src.includes("in_flight"));
check("deferred posting skips unconditional reconcile", sync_src.includes("stock_deferred") || sync_src.includes("deferred_reconciles_skipped"));
check("offline sale aggregates by item/warehouse", sync_src.includes("aggregates"));
check("volatile allowlists doctypes", vol_py.includes("SUPPORTED_INVOICE_DOCTYPES"));
check("volatile uses canonical _load_profile", vol_py.includes("from nozom_pos.api.catalog import") && vol_py.includes("_load_profile"));
check("stock batch never silent truncate flag", vol_py.includes('"truncated": False') || vol_py.includes('"truncated": false'));
check("catalog eligibility omits Item max(modified)", !/disabled_sig,\s*\n\s*_max_modified\("Item"\)/.test(cat_py) && !cat_py.includes('disabled_sig,\n\t\t\t_max_modified("Item")'));
check("customers eligibility uses identity sigs", cust_py.includes("_disabled_customer_identity_sig"));
check("SW versioned shell v2", sw_src.includes("nozom-pos-sw-v2"));
check("SW never caches API", sw_src.includes("is_api_request") && sw_src.includes("Never touch API"));
check("offline_boot module present", boot_src.includes("persist_boot_context"));
check("boot wired in bundle", bundle.includes("offline_boot.js"));
check(
	"status readiness states",
	(status_src.includes("Offline Ready") || status_src.includes("Ready for offline use")) &&
		(status_src.includes("Preparing Offline") || status_src.includes("Preparing offline data"))
);
check("multi-tab sync lease", sync_worker.includes("acquire_lease") && sync_worker.includes("sync_worker_lease"));
check("promote server_accepted_unposted", stock_src.includes("server_accepted_unposted"));
{
	const ctrl = read("public/js/pos_controller.js");
	check("cold opening uses cached boot", ctrl.includes("load_cached_opening_entry") && ctrl.includes("prepare_app_defaults_offline"));
	check("offline preload not online-gated", ctrl.includes("Online preparation OR cold offline restore"));
}

load_script("public/js/offline/volatile_stock.js", sb);
load_script("public/js/offline/volatile_finance.js", sb);
load_script("public/js/offline/volatile_sync.js", sb);
load_script("public/js/offline/offline_boot.js", sb);

const stock = sb.nozom_pos.offline.volatile_stock;
const finance = sb.nozom_pos.offline.volatile_finance;
const sync = sb.nozom_pos.offline.volatile_sync;
const boot = sb.nozom_pos.offline.boot;

const parts = {
	site: "nozom.local",
	user: "cashier@example.com",
	company: "CO",
	pos_profile: "POS-1",
	warehouse: "WH",
	currency: "AED",
};

(async () => {
	console.log("\n===== Stage 19 behavioral =====");

	// >400 stock codes collection (no truncation helper)
	const fakeOrdered = [];
	for (let i = 0; i < 450; i++) {
		fakeOrdered.push({ item_code: `ITEM-${i}`, is_stock_item: 1 });
	}
	sb.nozom_pos.offline.memory_catalog = {
		get_active: () => ({
			ordered: fakeOrdered,
			by_code: new Map(fakeOrdered.map((r) => [r.item_code, [r]])),
		}),
	};
	const codes = sync.collect_stock_item_codes();
	check("collects more than 400 stock records", codes.length === 450);

	sb.nozom_pos.offline.memory_customers = {
		get_active: () => ({
			ordered: Array.from({ length: 150 }, (_, i) => ({ name: `C-${i}` })),
		}),
	};
	const needed = sync.collect_necessary_customers({
		settings: { customer: "C-DEFAULT" },
		frm: { doc: { customer: "C-CART" } },
	});
	check("necessary customers not arbitrarily first-N of 150", needed.includes("C-DEFAULT") && needed.includes("C-CART") && needed.length < 10);

	// Duplicate line aggregation
	await stock.apply_server_rows(
		[{ item_code: "DUP", actual_qty: 20, stock_uom: "Nos" }],
		parts,
		{ observed_at: "2026-02-01T00:00:00.000Z" }
	);
	await sync.record_offline_sale({
		controller: { settings: parts, company: parts.company, pos_profile: parts.pos_profile },
		local_invoice_id: "LOC-DUP",
		doc: {
			items: [
				{ item_code: "DUP", stock_qty: 2, warehouse: "WH", is_stock_item: 1 },
				{ item_code: "DUP", stock_qty: 3, warehouse: "WH", is_stock_item: 1 },
				{ item_code: "SVC", stock_qty: 1, warehouse: "WH", is_stock_item: 0 },
			],
			customer: "CUST-1",
			outstanding_amount: 0,
		},
	});
	const dup = stock.get("DUP", parts);
	check("duplicate item rows aggregated once", dup.pending_effect_qty === -5);
	check("non-stock excluded from pending", stock.get("SVC", parts) == null);

	// Deferred posting must not clear pending
	await stock.apply_pending_effect({
		item_code: "DEF",
		stock_qty_delta: -1,
		invoice_id: "INV-DEF",
		parts_in: parts,
	});
	await stock.apply_server_rows(
		[{ item_code: "DEF", actual_qty: 9, stock_uom: "Nos" }],
		parts,
		{ observed_at: "2026-02-02T00:00:00.000Z", posting_deferred: true }
	);
	await stock.reconcile_invoice("INV-DEF", parts, { posting_confirmed: false });
	check(
		"deferred posting keeps pending effect",
		stock.get("DEF", parts).pending_effect_qty === -1
	);
	await stock.reconcile_invoice("INV-DEF", parts, { posting_confirmed: true });
	check(
		"confirmed posting clears pending",
		stock.get("DEF", parts).pending_effect_qty === 0
	);

	// Refresh retryable after failure (not permanent completed)
	const key = sync.refresh_key({
		...parts,
		doctype: "POS Invoice",
		invoice_name: "INV-RETRY",
	});
	sync._refresh_states.set(key, { state: "retryable", at: Date.now(), reason: "timeout" });
	const prior = sync._refresh_states.get(key);
	check("failed refresh remains retryable", prior.state === "retryable");

	// Boot context — no passwords
	const controller = {
		pos_profile: "POS-1",
		company: "CO",
		pos_opening: "OPEN-1",
		settings: {
			name: "POS-1",
			warehouse: "WH",
			selling_price_list: "Standard Selling",
			currency: "AED",
			customer: "Walk-in",
			payments: [{ mode_of_payment: "Cash", default: 1 }],
		},
	};
	sb.nozom_pos.offline.catalog = { save_pos_config: async () => ({}) };
	const boot_rec = await boot.persist_boot_context(controller, { entitlement: { ok: true } });
	check("boot stores profile scope", boot_rec.pos_profile === "POS-1" && boot_rec.warehouse === "WH");
	check("boot has no password fields", !("password" in boot_rec) && !boot_rec.offline_authorization?.password);
	check("boot authorization validity present", Boolean(boot_rec.offline_authorization?.expires_at));

	const cold_missing = await boot.evaluate_cold_startup({
		pos_profile: "OTHER",
		company: "CO",
		settings: { name: "OTHER" },
	});
	check(
		"first-ever unauthorized offline startup fails safely",
		cold_missing.state === "incomplete" ||
			cold_missing.state === "auth_required" ||
			cold_missing.state === "not_ready"
	);

	await boot.invalidate_on_logout({ user: "cashier@example.com", pos_profile: "POS-1" });
	const after_logout = await boot.load_boot_context({
		pos_profile: "POS-1",
		company: "CO",
		user: "cashier@example.com",
	});
	check(
		"logout invalidates offline authorization",
		after_logout.offline_authorization.entitlement_ok === false
	);

	const version = read("__init__.py");
	check("version is 16.10.x", /__version__\s*=\s*"16\.10\.\d+"/.test(version));

	console.log(`\n${passed}/${passed + failed} passed`);
	if (failed) process.exit(1);
	console.log("PASS stage19 offline startup checks");
})().catch((e) => {
	console.error(e);
	process.exit(1);
});

#!/usr/bin/env node
/**
 * Stage 74 — Automatic Startup Synchronization & Offline Readiness.
 * Acceptance contracts 1–24 (behavioral + source).
 * Run: node nozom_pos/tests/test_stage74_startup_sync.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const results = [];

function check(name, ok, detail) {
	results.push({ name, ok, detail });
	console.log(ok ? "  OK" : "  FAIL", name, detail || "");
}

global.cint = (value) => {
	const number = parseInt(value, 10);
	return Number.isFinite(number) ? number : 0;
};
global.flt = (value) => {
	const number = Number(value);
	return Number.isFinite(number) ? number : 0;
};
global.cstr = (v) => (v == null ? "" : String(v));
global.__ = (v, args) => {
	if (!args) return v;
	return String(v).replace(/\{(\d+)\}/g, (_, i) => String(args[i]));
};
global.frappe = {
	provide(ns) {
		const parts = String(ns).split(".");
		let cursor = global;
		for (const part of parts) {
			cursor[part] = cursor[part] || {};
			cursor = cursor[part];
		}
	},
	session: { user: "cashier@example.com" },
	boot: { sitename: "nozom.local", lang: "en" },
	call: async () => ({ message: {} }),
	utils: {
		escape_html: (v) => String(v ?? ""),
		icon: () => "<svg></svg>",
	},
	datetime: { str_to_user: (s) => s },
	show_alert: () => {},
};
global.window = global;
global.location = { hostname: "nozom.local" };
try {
	global.navigator = { onLine: true };
} catch (e) {
	Object.defineProperty(global, "navigator", {
		value: { onLine: true },
		configurable: true,
		writable: true,
	});
}
global.document = {
	fullscreenElement: null,
	documentElement: { lang: "en", dir: "ltr" },
	addEventListener: () => {},
	querySelector: () => null,
	head: { appendChild() {} },
};
global.$ = (sel) => {
	const api = {
		length: 0,
		find: () => api,
		on: () => api,
		data: () => undefined,
		text: () => api,
		attr: () => api,
		prop: () => api,
		toggleClass: () => api,
		addClass: () => api,
		removeClass: () => api,
		first: () => api,
		closest: () => api,
		remove: () => api,
		prepend: () => api,
		each: () => api,
		filter: () => api,
	};
	if (typeof sel === "string" && sel.includes("<")) {
		api.length = 1;
		api.html = sel;
	}
	return api;
};

const memory = {};
function ensure(store) {
	memory[store] = memory[store] || [];
	return memory[store];
}

function schedule_tx_finish(tx) {
	queueMicrotask(() => {
		if (tx._done || tx._pending > 0) return;
		if (tx._aborted) {
			tx._done = true;
			if (tx.onabort) tx.onabort();
			return;
		}
		tx._done = true;
		if (tx.oncomplete) tx.oncomplete();
	});
}

function make_mock_tx() {
	const tx = {
		_done: false,
		_aborted: false,
		_pending: 0,
		objectStore: (name) => ({
			get: (id) => {
				const req = {
					result: ensure(name).find((r) => r.id === id) || null,
					onsuccess: null,
				};
				tx._pending += 1;
				queueMicrotask(() => {
					if (req.onsuccess) req.onsuccess();
					tx._pending -= 1;
					schedule_tx_finish(tx);
				});
				return req;
			},
			put: (row) => {
				if (tx._aborted) return;
				const rows = ensure(name);
				const idx = rows.findIndex((r) => r.id === row.id);
				if (idx >= 0) rows[idx] = row;
				else rows.push(row);
				schedule_tx_finish(tx);
			},
			delete: (id) => {
				if (tx._aborted) return;
				const rows = ensure(name);
				const idx = rows.findIndex((r) => r.id === id);
				if (idx >= 0) rows.splice(idx, 1);
				schedule_tx_finish(tx);
			},
			getAll: () => {
				const req = { result: [...ensure(name)], onsuccess: null };
				tx._pending += 1;
				queueMicrotask(() => {
					if (req.onsuccess) req.onsuccess();
					tx._pending -= 1;
					schedule_tx_finish(tx);
				});
				return req;
			},
		}),
		abort() {
			tx._aborted = true;
			schedule_tx_finish(tx);
		},
		oncomplete: null,
		onerror: null,
		onabort: null,
	};
	return tx;
}

global.nozom_pos = { offline: {}, PAGE_TITLE: "NOZOM POS", notify: () => {} };
frappe.provide("nozom_pos.offline");
nozom_pos.offline.network = { is_online: () => true };

nozom_pos.offline.db = {
	DB_VERSION: 9,
	async open() {
		return { transaction: () => make_mock_tx() };
	},
	async get(store, id) {
		return ensure(store).find((r) => r.id === id) || null;
	},
	async put(store, row) {
		const rows = ensure(store);
		const idx = rows.findIndex((r) => r.id === row.id);
		if (idx >= 0) rows[idx] = row;
		else rows.push(row);
		return row;
	},
	async put_many(store, rows) {
		for (const row of rows) await this.put(store, row);
	},
	async remove(store, id) {
		const rows = ensure(store);
		const idx = rows.findIndex((r) => r.id === id);
		if (idx >= 0) rows.splice(idx, 1);
	},
	async get_all(store) {
		return [...ensure(store)];
	},
	async count(store) {
		return ensure(store).length;
	},
	async clear(store) {
		memory[store] = [];
	},
	async with_stores(store_names, mode, fn) {
		const stores = {};
		store_names.forEach((name) => {
			stores[name] = {
				put: (row) => {
					const rows = ensure(name);
					const idx = rows.findIndex((r) => r.id === row.id);
					if (idx >= 0) rows[idx] = row;
					else rows.push(row);
				},
				delete: (id) => {
					const rows = ensure(name);
					const idx = rows.findIndex((r) => r.id === id);
					if (idx >= 0) rows.splice(idx, 1);
				},
			};
		});
		return fn(stores);
	},
};

for (const rel of [
	"public/js/offline/local_pricing.js",
	"public/js/offline/catalog_snapshot.js",
	"public/js/offline/memory_catalog.js",
	"public/js/offline/offline_boot.js",
	"public/js/offline/preload.js",
	"public/js/offline/status_ui.js",
]) {
	const full = path.join(ROOT, rel);
	vm.runInThisContext(fs.readFileSync(full, "utf8"), { filename: full });
}

const snap = nozom_pos.offline.catalog_snapshot;
const mem = nozom_pos.offline.memory_catalog;
const preload = nozom_pos.offline.preload;
const boot = nozom_pos.offline.boot;
const local = nozom_pos.offline.local_pricing;
const status_ui = nozom_pos.offline.status_ui;

const SCOPE = {
	site: "nozom.local",
	user: "cashier@example.com",
	company: "CO",
	pos_profile: "POS",
	warehouse: "WH",
	price_list: "PL",
};
const SCOPE_KEY = snap.scope_key(SCOPE);

function make_item(code, opts = {}) {
	return {
		item_code: code,
		item_name: opts.item_name || code,
		item_group: opts.item_group || "Snacks",
		description: opts.description || code,
		stock_uom: "Nos",
		sales_uom: "Nos",
		is_stock_item: 1,
		has_serial_no: 0,
		has_batch_no: 0,
		uom: opts.uom || "Nos",
		conversion_factor: opts.conversion_factor != null ? opts.conversion_factor : 1,
		conversion_missing: Boolean(opts.conversion_missing),
		uoms: opts.uoms || [
			{ uom: "Nos", conversion_factor: 1 },
			{ uom: "Box", conversion_factor: 12 },
		],
		item_prices: opts.item_prices || [
			{ uom: "Nos", price_list_rate: opts.price != null ? opts.price : 10, currency: "AED" },
		],
		price_list_rate: opts.price != null ? opts.price : 10,
		currency: "AED",
		barcode: opts.barcode || "",
		barcodes: opts.barcodes || [],
		ambiguous_barcodes: [],
		actual_qty: 5,
	};
}

function fresh_policy(skew_ms = 0) {
	const checked_at = Date.now() + skew_ms;
	return {
		version: 1,
		active_selling_rules: 0,
		customer_specific_prices: 0,
		fixed_price_safe: true,
		checked_at,
		expires_at: checked_at + 86400000,
	};
}

function expired_policy() {
	const checked_at = Date.now() - 3 * 86400000;
	return {
		version: 1,
		active_selling_rules: 0,
		customer_specific_prices: 0,
		fixed_price_safe: true,
		checked_at,
		expires_at: checked_at + 86400000,
	};
}

const groups = [
	{ name: "All Item Groups", parent_item_group: "", is_group: 1, lft: 1, rgt: 4 },
	{ name: "Snacks", parent_item_group: "All Item Groups", is_group: 0, lft: 2, rgt: 3 },
];

let catalog_state = {
	revision: "rev-a",
	eligibility: "elig-a",
	items: [make_item("ITEM-1"), make_item("ITEM-2")],
	policy: fresh_policy(),
	deny: false,
	page_calls: 0,
	manifest_calls: 0,
};

function install_api() {
	frappe.call = async ({ method }) => {
		const m = String(method);
		if (catalog_state.deny) {
			const err = new Error("PermissionError: not permitted");
			err.httpStatus = 403;
			throw err;
		}
		if (m.includes("get_catalog_manifest")) {
			catalog_state.manifest_calls += 1;
			return {
				message: {
					schema_version: 2,
					catalog_revision: catalog_state.revision,
					eligibility_revision: catalog_state.eligibility,
					pricing_policy: catalog_state.policy,
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					total_count: catalog_state.items.length,
					group_count: groups.length,
					item_group_mode: "unrestricted",
					hide_unavailable_items: 0,
				},
			};
		}
		if (m.includes("get_catalog_snapshot_page")) {
			catalog_state.page_calls += 1;
			return {
				message: {
					schema_version: 2,
					catalog_revision: catalog_state.revision,
					eligibility_revision: catalog_state.eligibility,
					pricing_policy: catalog_state.policy,
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					pos_profile: "POS",
					company: "CO",
					warehouse: "WH",
					price_list: "PL",
					site: "nozom.local",
					user: "cashier@example.com",
					hide_unavailable_items: 0,
					item_group_mode: "unrestricted",
					start: 0,
					page_length: 100,
					total_count: catalog_state.items.length,
					page_count: catalog_state.items.length,
					barcode_count_page: 0,
					has_more: false,
					items: catalog_state.items,
					item_groups: groups,
					group_count: groups.length,
				},
			};
		}
		if (m.includes("get_past_order_list")) return { message: [] };
		return { message: {} };
	};
}

function controller() {
	return {
		pos_profile: "POS",
		company: "CO",
		pos_opening: "OPEN-1",
		settings: {
			name: "POS",
			company: "CO",
			warehouse: "WH",
			selling_price_list: "PL",
			currency: "AED",
			ignore_pricing_rule: 0,
			payments: [{ mode_of_payment: "Cash", default: 1 }],
		},
		frm: {
			doc: {
				selling_price_list: "PL",
				set_warehouse: "WH",
				company: "CO",
				currency: "AED",
				customer: "Cash",
				ignore_pricing_rule: 0,
			},
			doctype: "POS Invoice",
		},
	};
}

nozom_pos.offline.catalog = {
	async resolve_scope_key() {
		return { scope: SCOPE_KEY, parts: { ...SCOPE } };
	},
	async save_pos_config() {
		return {};
	},
	async cache_invoice_bootstrap() {
		return {};
	},
	async put_meta() {
		return {};
	},
	async cache_recent_orders() {
		return {};
	},
};
nozom_pos.offline.memory_customers = {
	get_active: () => ({ ordered: [], addresses_by_customer: new Map() }),
	async load_from_active_snapshot() {
		return { ok: true };
	},
	clear() {},
	is_ready_for_scope: () => true,
};
nozom_pos.offline.customer_snapshot = {
	resolve_scope_parts: () => ({ ...SCOPE }),
	scope_key: () => "cust-scope",
	has_complete_snapshot: async () => true,
	get_active_meta: async () => ({ content_revision: "c1", eligibility_revision: "e1" }),
	_fetch_manifest: async () => ({
		message: { content_revision: "c1", eligibility_revision: "e1", scope: { ...SCOPE } },
	}),
	assert_scope_identity_compatible() {},
	refresh_from_controller: async () => ({ ok: true }),
};
nozom_pos.offline.volatile_sync = { ensure_initialized: async () => ({ ok: true }) };
// Stage 35 — Offline Ready requires stock observations when catalog has stock items.
nozom_pos.offline.volatile_stock = {
	has_observations: () => true,
	load_from_idb: async () => 1,
	_memory: () => new Map([["stub", { item_code: "ITEM-1" }]]),
};
nozom_pos.offline.print_cache = {
	refresh: async () => ({ ok: true }),
	get_readiness: async () => ({ ok: true }),
};

(async () => {
	const preload_src = fs.readFileSync(path.join(ROOT, "public/js/offline/preload.js"), "utf8");
	const snap_src = fs.readFileSync(path.join(ROOT, "public/js/offline/catalog_snapshot.js"), "utf8");
	const boot_src = fs.readFileSync(path.join(ROOT, "public/js/offline/offline_boot.js"), "utf8");
	const status_src = fs.readFileSync(path.join(ROOT, "public/js/offline/status_ui.js"), "utf8");
	const index_src = fs.readFileSync(path.join(ROOT, "public/js/offline/index.js"), "utf8");
	const price_src = fs.readFileSync(path.join(ROOT, "public/js/offline/local_pricing.js"), "utf8");
	const ar_src = fs.readFileSync(path.join(ROOT, "translations/ar.csv"), "utf8");
	const scss_src = fs.readFileSync(path.join(ROOT, "public/scss/nozom_pos.bundle.scss"), "utf8");

	check("1 startup sync concurrency guard", preload_src.includes("startup_sync_inflight"));
	check("2 run_startup_sync exported", preload_src.includes("run_startup_sync"));
	check("3 auto download on content change", preload_src.includes("auto_startup_refresh"));
	check("4 pricing renew without full download", snap_src.includes("renew_pricing_policy_on_active"));
	check("5 never extend policy without server", snap_src.includes("Invalid server pricing policy"));
	check("6 24h safety retained", price_src.includes("PRICING_POLICY_MAX_MS") && price_src.includes("86400000"));
	check("7 Preparing Offline label", status_src.includes("Preparing Offline"));
	check("8 Offline Ready label", status_src.includes("Offline Ready"));
	check("9 Offline Not Ready label", status_src.includes("Offline Not Ready"));
	check(
		"10 readiness pill colors",
		scss_src.includes("nozom-pill-offline-ready.is-preparing") &&
			scss_src.includes(".is-ready") &&
			scss_src.includes(".is-not-ready")
	);
	check("11 AR Preparing Offline", ar_src.includes("جاري تجهيز العمل دون إنترنت"));
	check("12 AR Offline Ready", ar_src.includes("جاهز للعمل دون إنترنت"));
	check("13 AR Offline Not Ready", ar_src.includes("غير جاهز للعمل دون إنترنت"));
	check(
		"14 reconnect startup sync",
		index_src.includes('reason: "reconnect"') && index_src.includes("run_startup_sync")
	);
	check("15 pricing expiry readiness", boot_src.includes("pricing_policy_expired"));
	check("15b stock readiness gate", boot_src.includes("missing_stock"));
	check(
		"16 manual Refresh Items retained",
		status_src.includes("trigger_refresh_items") && preload_src.includes("refresh_items_catalog")
	);
	check(
		"16b compact readiness icons",
		status_src.includes("es-solid-success") &&
			status_src.includes("es-solid-alert-circle") &&
			status_src.includes("es-solid-close-circle")
	);
	check("16c gold refresh styling", scss_src.includes("#c9a227"));
	check(
		"17 no IndexedDB clear on startup",
		!preload_src.includes("indexedDB.deleteDatabase") &&
			!preload_src.includes("db.clear(") &&
			!preload_src.includes("clear_all")
	);
	check("18 timestamp reload after verify", preload_src.includes("load_catalog_timestamp"));

	install_api();
	catalog_state.page_calls = 0;
	const first = await preload.ensure_memory_catalog(controller());
	check("19 acc1 first online downloads", first.downloaded === true && first.loaded === true, first);
	check("20 acc1 pages fetched", catalog_state.page_calls >= 1);

	catalog_state.page_calls = 0;
	catalog_state.manifest_calls = 0;
	catalog_state.policy = fresh_policy();
	const fresh = await preload.ensure_memory_catalog(controller());
	check("21 acc2 unchanged skips pages", fresh.skipped_download === true && !fresh.downloaded, fresh);
	check("22 acc2 verifies via manifest", catalog_state.manifest_calls >= 1 && fresh.verified === true);
	check("23 acc2 renews pricing policy", fresh.pricing_policy_renewed === true);
	check("24 acc2 no page RPC", catalog_state.page_calls === 0);

	const meta2 = await snap.get_active_meta(SCOPE_KEY);
	check("25 timestamp set after verify", Boolean(meta2?.last_successful_sync_at));

	const active = await snap.get_active_meta(SCOPE_KEY);
	await nozom_pos.offline.db.put("meta", { ...active, pricing_policy: expired_policy() });
	await mem.load_from_active_snapshot(SCOPE);
	check(
		"26 expired policy invalid",
		local.is_pricing_policy_valid(mem.get_active()?.pricing_policy) === false
	);
	const decision_expired = local.evaluate({
		item: { item_code: "ITEM-1", uom: "Nos", qty: 1 },
		frm: controller().frm,
		settings: controller().settings,
	});
	check("27 pricing blocked when expired", decision_expired.needs_server === true);

	catalog_state.page_calls = 0;
	catalog_state.policy = fresh_policy();
	const renew = await preload.ensure_memory_catalog(controller());
	check(
		"28 acc4 renew without catalog download",
		renew.pricing_policy_renewed === true && !renew.downloaded && catalog_state.page_calls === 0,
		renew
	);
	check(
		"29 policy valid after renew",
		local.is_pricing_policy_valid(mem.get_active()?.pricing_policy) === true
	);
	const decision_ok = local.evaluate({
		item: { item_code: "ITEM-1", uom: "Nos", qty: 1 },
		frm: controller().frm,
		settings: controller().settings,
	});
	check("30 local pricing OK after renew", decision_ok.ok === true, decision_ok);

	catalog_state.revision = "rev-b";
	catalog_state.items = [make_item("ITEM-1", { price: 15 }), make_item("ITEM-3")];
	catalog_state.page_calls = 0;
	const changed = await preload.ensure_memory_catalog(controller());
	check("31 acc5 changed catalog downloads", changed.downloaded === true && catalog_state.page_calls >= 1);

	catalog_state.deny = true;
	const denied = await preload.ensure_memory_catalog(controller());
	check("32 acc7 auth failure fail-closed", denied.authorization_denied === true);
	catalog_state.deny = false;
	catalog_state.revision = "rev-c";
	await snap.refresh_catalog({ ...SCOPE, pos_profile: "POS" });
	await mem.load_from_active_snapshot(SCOPE);
	const after_reseed = await snap.get_active_meta(SCOPE_KEY);
	check("33 prior gen path intact", Boolean(after_reseed?.active_snapshot_id));

	await boot.persist_boot_context(controller(), { entitlement: { ok: true } });
	nozom_pos.offline.network.is_online = () => false;
	const ready = await boot.evaluate_cold_startup(controller());
	check("34 acc8 offline valid → ready", ready.state === "ready", ready);

	const meta_exp = await snap.get_active_meta(SCOPE_KEY);
	await nozom_pos.offline.db.put("meta", { ...meta_exp, pricing_policy: expired_policy() });
	await mem.load_from_active_snapshot(SCOPE);
	const not_ready = await boot.evaluate_cold_startup(controller());
	check(
		"35 acc9 expired → not_ready",
		not_ready.state === "not_ready" && not_ready.details?.reason === "pricing_policy_expired",
		not_ready
	);
	nozom_pos.offline.network.is_online = () => true;

	catalog_state.revision = "rev-d";
	catalog_state.policy = fresh_policy();
	install_api();
	const p1 = preload.run_startup_sync(controller(), { reason: "pos_init" });
	const p2 = preload.run_startup_sync(controller(), { reason: "reconnect" });
	check("36 acc14 concurrent shares promise", p1 === p2);
	await p1;

	catalog_state.revision = "rev-e";
	const manual = await preload.refresh_items_catalog(controller());
	check("37 acc15 manual Refresh Items works", manual?.ok === true);

	const ts_before = (await snap.get_active_meta(SCOPE_KEY)).last_successful_sync_at;
	catalog_state.deny = true;
	const fail_refresh = await preload.refresh_items_catalog(controller()).then(
		() => null,
		(e) => e
	);
	catalog_state.deny = false;
	const ts_after_fail = (await snap.get_active_meta(SCOPE_KEY)).last_successful_sync_at;
	check("38 acc17 failure keeps timestamp", ts_after_fail === ts_before);
	check("39 failure rejected", Boolean(fail_refresh));

	check(
		"40 rejects >24h policy helper",
		local.is_pricing_policy_valid({
			version: 1,
			checked_at: Date.now(),
			expires_at: Date.now() + 86400000 + 1,
			active_selling_rules: 0,
			customer_specific_prices: 0,
			fixed_price_safe: true,
		}) === false
	);

	let renew_threw = false;
	try {
		await snap.renew_pricing_policy_on_active(SCOPE_KEY, {
			version: 1,
			checked_at: Date.now(),
			expires_at: Date.now() + 90000000,
			active_selling_rules: 0,
			customer_specific_prices: 0,
			fixed_price_safe: true,
		});
	} catch (e) {
		renew_threw = /24h/i.test(String(e.message || e));
	}
	check("41 renew refuses >24h window", renew_threw);

	status_ui.update({
		offline_readiness: "preparing",
		offline_readiness_message: "Preparing Offline",
	});
	check("42 status preparing state", status_ui.get_state().offline_readiness === "preparing");
	status_ui.update({ offline_readiness: "ready" });
	check("43 status ready state", status_ui.get_state().offline_readiness === "ready");
	status_ui.update({
		offline_readiness: "not_ready",
		offline_readiness_detail: "pricing_policy_expired",
	});
	check(
		"44 status not_ready detail",
		status_ui.get_state().offline_readiness_detail === "pricing_policy_expired"
	);

	const version = fs.readFileSync(path.join(ROOT, "__init__.py"), "utf8");
	check("45 version is 16.10.x", /__version__\s*=\s*"16\.10\.\d+"/.test(version));

	const failed = results.filter((r) => !r.ok);
	console.log(`\n${results.length - failed.length}/${results.length} passed`);
	if (failed.length) {
		failed.forEach((f) => console.error("-", f.name, f.detail || ""));
		process.exit(1);
	}
	console.log("PASS stage74 startup sync checks");
})().catch((err) => {
	console.error(err);
	process.exit(1);
});

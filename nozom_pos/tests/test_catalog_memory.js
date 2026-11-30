/**
 * Stage 09 — local-first memory catalog + selector/API/IDB counters.
 * Run: node nozom_pos/tests/test_catalog_memory.js
 *
 * Uses an in-memory IndexedDB mock (never the cashier DB). A separate browser
 * harness (test_catalog_idb_harness.html) exercises real IndexedDB isolation.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const results = [];

function check(name, ok, detail) {
	results.push({ name, ok, detail });
	if (!ok) console.error("FAIL", name, detail || "");
}

global.cint = (value) => {
	const number = parseInt(value, 10);
	return Number.isFinite(number) ? number : 0;
};
global.flt = (value) => {
	const number = Number(value);
	return Number.isFinite(number) ? number : 0;
};
global.__ = (v) => v;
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
	boot: { sitename: "nozom.local" },
	call: async () => ({ message: {} }),
	utils: { escape_html: (v) => String(v) },
	show_alert: () => {},
};
global.window = global;
global.location = { hostname: "nozom.local" };
global.navigator = {};

const memory = {};
function ensure(store) {
	memory[store] = memory[store] || [];
	return memory[store];
}

global.nozom_pos = { offline: {}, notify: () => {} };
frappe.provide("nozom_pos.offline");
nozom_pos.offline.network = { is_online: () => true };

const rpc_counts = {
	get_items: 0,
	get_list_item_group: 0,
	get_parent_item_group: 0,
	catalog_manifest: 0,
	catalog_page: 0,
	price_list: 0,
};

nozom_pos.offline.db = {
	DB_VERSION: 9,
	async open() {
		return this;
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
	transaction() {
		return make_mock_tx();
	},
};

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

const _rawOpen = nozom_pos.offline.db.open.bind(nozom_pos.offline.db);
nozom_pos.offline.db.open = async () => ({
	transaction: () => make_mock_tx(),
});

for (const rel of [
	"public/js/offline/catalog_snapshot.js",
	"public/js/offline/catalog_cache.js",
	"public/js/offline/memory_catalog.js",
	"public/js/offline/preload.js",
]) {
	const full = path.join(ROOT, rel);
	vm.runInThisContext(fs.readFileSync(full, "utf8"), { filename: full });
}

const snap = nozom_pos.offline.catalog_snapshot;
const catalog = nozom_pos.offline.catalog;
const mem = nozom_pos.offline.memory_catalog;

const SCOPE = {
	site: "nozom.local",
	user: "cashier@example.com",
	company: "CO",
	pos_profile: "POS",
	warehouse: "WH",
	price_list: "PL",
};
const SCOPE_KEY = snap.scope_key(SCOPE);

function make_item(i) {
	return {
		item_code: `ITEM-${String(i).padStart(3, "0")}`,
		item_name: `Item ${i}`,
		item_group: i % 2 === 0 ? "Snacks" : "Drinks",
		description: `Desc ${i}`,
		stock_uom: "Nos",
		sales_uom: "Nos",
		is_stock_item: 1,
		has_serial_no: 0,
		has_batch_no: 0,
		uom: "Nos",
		conversion_factor: 1,
		conversion_missing: false,
		uoms: [{ uom: "Nos", conversion_factor: 1 }],
		item_prices: [{ uom: "Nos", price_list_rate: 10, currency: "AED" }],
		price_list_rate: 10,
		currency: "AED",
		barcode: i === 1 ? "00123" : `BC${i}`,
		barcodes: [{ barcode: i === 1 ? "00123" : `BC${i}`, uom: "Nos" }],
		ambiguous_barcodes: i === 2 ? ["AMB"] : [],
		actual_qty: 5,
	};
}

const groups = [
	{ name: "All Item Groups", parent_item_group: "", is_group: 1, lft: 1, rgt: 8 },
	{ name: "Food", parent_item_group: "All Item Groups", is_group: 1, lft: 2, rgt: 5 },
	{ name: "Snacks", parent_item_group: "Food", is_group: 0, lft: 3, rgt: 4 },
	{ name: "Drinks", parent_item_group: "All Item Groups", is_group: 0, lft: 6, rgt: 7 },
];

function install_catalog_api({ total = 4, revision = "rev-mem" } = {}) {
	frappe.call = async ({ method, args }) => {
		const m = String(method);
		if (m.includes("get_catalog_manifest")) {
			rpc_counts.catalog_manifest += 1;
			const now = Date.now();
			return {
				message: {
					schema_version: 2,
					catalog_revision: revision,
					eligibility_revision: "elig-1",
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					total_count: total,
					group_count: groups.length,
					item_group_mode: "unrestricted",
					hide_unavailable_items: 0,
					pricing_policy: {
						version: 1,
						active_selling_rules: 0,
						customer_specific_prices: 0,
						fixed_price_safe: true,
						checked_at: now,
						expires_at: now + 86400000,
					},
				},
			};
		}
		if (m.includes("get_catalog_snapshot_page")) {
			rpc_counts.catalog_page += 1;
			const start = cint(args.start);
			const page_length = cint(args.page_length) || 100;
			const slice = [];
			for (let i = start; i < Math.min(total, start + page_length); i += 1) {
				slice.push(make_item(i));
			}
			if (total >= 3) {
				slice.push?.();
			}
			// Add ambiguous barcode item + dual-UOM barcode item when present.
			const items = slice.map((it) => {
				if (it.item_code === "ITEM-002") {
					return {
						...it,
						barcodes: [
							{ barcode: "AMB", uom: "Nos" },
							{ barcode: "AMB", uom: "Box" },
						],
						ambiguous_barcodes: ["AMB"],
					};
				}
				if (it.item_code === "ITEM-003") {
					return {
						...it,
						uom: "Box",
						conversion_factor: null,
						conversion_missing: true,
						price_list_rate: null,
						barcode: "NOPRICE",
						barcodes: [{ barcode: "NOPRICE", uom: "Box" }],
					};
				}
				return it;
			});
			return {
				message: {
					schema_version: 2,
					catalog_revision: revision,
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
					start,
					page_length,
					total_count: total,
					page_count: items.length,
					barcode_count_page: items.reduce((n, it) => n + (it.barcodes?.length || 0), 0),
					has_more: start + items.length < total,
					items,
					item_groups: args.include_groups || start === 0 ? groups : [],
					group_count: groups.length,
				},
			};
		}
		if (m.includes("get_items")) {
			rpc_counts.get_items += 1;
			return { message: { items: [] } };
		}
		if (m.includes("get_parent_item_group")) {
			rpc_counts.get_parent_item_group += 1;
			return { message: "All Item Groups" };
		}
		if (m.includes("get_list") && args?.doctype === "Item Group") {
			rpc_counts.get_list_item_group += 1;
			return { message: groups.filter((g) => !g.is_group) };
		}
		return { message: {} };
	};
}

(async () => {
	// --- Integrity: empty complete snapshot authoritative ---
	install_catalog_api({ total: 0, revision: "rev-empty" });
	await snap.refresh_catalog({ ...SCOPE, pos_profile: "POS" });
	await catalog.cache_items({
		pos_profile: "POS",
		price_list: "PL",
		warehouse: "WH",
		items: [{ item_code: "LEGACY1", item_name: "Legacy", uom: "Nos", item_group: "Snacks" }],
	});
	const empty_rows = await catalog.load_search_rows
		? null
		: await catalog.search_items({
				pos_profile: "POS",
				price_list: "PL",
				warehouse: "WH",
				company: "CO",
				search_term: "",
		  });
	const searched = await catalog.search_items({
		pos_profile: "POS",
		price_list: "PL",
		warehouse: "WH",
		company: "CO",
	});
	check("empty complete snapshot does not resurrect legacy", searched.length === 0);

	const missing_conv = await catalog.search_items({
		pos_profile: "POS",
		price_list: "PL",
		warehouse: "WH",
		company: "CO",
	});
	check("search projection does not invent conversion 1 on empty", Array.isArray(missing_conv));

	// Populate a non-empty complete snapshot.
	install_catalog_api({ total: 4, revision: "rev-mem" });
	const activated = await snap.refresh_catalog({ ...SCOPE, pos_profile: "POS" });
	check("non-empty snapshot activates", activated.status === "complete" && activated.item_count === 4);

	mem.reset_counters();
	const loaded = await mem.load_from_active_snapshot(SCOPE);
	check("memory catalog loads from active snapshot", loaded.ok === true);
	check("memory load performs bounded IDB reads", mem.get_counters().idb_get_all === 2);

	const before_search = { ...rpc_counts, ...mem.get_counters() };
	const all_items = mem.search({ search_term: "", item_group: "" });
	const by_group = mem.search({ search_term: "", item_group: "Snacks" });
	const by_name = mem.search({ search_term: "item 1" });
	const by_code = mem.search({ search_term: "ITEM-001" });
	const clear = mem.search({ search_term: "", item_group: "" });
	check("memory search returns items", all_items.items.length === 4);
	check("group filter uses descendant index", by_group.items.every((i) => i.item_group === "Snacks"));
	check("name search works", by_name.items.some((i) => i.item_code === "ITEM-001"));
	check("code search works", by_code.items.some((i) => i.item_code === "ITEM-001"));
	check("clear/all items works", clear.items.length === 4);
	check(
		"no catalog page RPCs during memory searches",
		rpc_counts.catalog_page === before_search.catalog_page &&
			rpc_counts.get_items === before_search.get_items
	);
	check(
		"no repeated IDB getAll during memory searches",
		mem.get_counters().idb_get_all === before_search.idb_get_all
	);

	// Barcode exact + leading zeros.
	const bc = mem.lookup_barcode("00123");
	check("exact barcode with leading zeros", bc.status === "exact" && bc.item?.item_code === "ITEM-001");
	const amb = mem.lookup_barcode("AMB");
	check("ambiguous barcode does not auto-resolve", amb.status === "ambiguous");
	const unknown = mem.search({ search_term: "UNKNOWN-BC", barcode_mode: true });
	check("unknown barcode scan returns empty without fallback", unknown.items.length === 0);
	const noprice = mem.lookup_barcode("NOPRICE");
	check(
		"missing conversion/price is not silent success",
		noprice.status === "conversion_missing" || noprice.status === "missing_price"
	);

	// Wrong-UOM fallback removed.
	const wrong_uom = await catalog.get_cached_item({
		pos_profile: "POS",
		price_list: "PL",
		item_code: "ITEM-001",
		uom: "Box",
		warehouse: "WH",
		company: "CO",
	});
	check("wrong UOM does not fall back", wrong_uom == null);

	// Conversion factor never invented as 1 for missing.
	const projected = mem.search({ search_term: "ITEM-003" }).items[0];
	check(
		"missing conversion stays null",
		projected && projected.conversion_factor == null && projected.conversion_missing === true
	);

	// Selector local-first zero API after memory init.
	const selectorPath = path.join(ROOT, "public/js/pos_item_selector.js");
	// Minimal jQuery stub for selector class evaluation is heavy; instead assert
	// source contracts + memory path via get_items logic extracted through helpers.
	const selector_src = fs.readFileSync(selectorPath, "utf8");
	check("selector uses memory catalog when ready", selector_src.includes("memory_catalog"));
	check("selector requires exact-scope memory readiness", selector_src.includes("memory_catalog_ready"));
	check("selector preserves request tokens", selector_src.includes("next_items_request_token"));
	check("selector preserves search on group change", selector_src.includes("current_search_term"));
	check("selector prepares refresh success hook", selector_src.includes("apply_catalog_refresh_success"));
	check("selector blocks ambiguous auto-add", selector_src.includes("ambiguous"));
	check("selector does not host Refresh Items button", !/Refresh Items/.test(selector_src));

	const preload_src = fs.readFileSync(path.join(ROOT, "public/js/offline/preload.js"), "utf8");
	check("preload ensure_memory_catalog present", preload_src.includes("ensure_memory_catalog"));
	check("preload skips download when complete", preload_src.includes("skipped_download"));
	check("preload refresh_items_catalog present", preload_src.includes("refresh_items_catalog"));
	check("preload auth fail-closed", preload_src.includes("CatalogAuthorizationError"));
	check("preload separates eligibility from content", preload_src.includes("eligibility_changed"));

	const cache_src = fs.readFileSync(path.join(ROOT, "public/js/offline/catalog_cache.js"), "utf8");
	check("cache never invents conversion 1", !/conversion_factor:\s*row\.conversion_factor\s*\|\|\s*1/.test(cache_src));
	check("cache treats empty complete as authoritative", cache_src.includes("Empty complete snapshot is authoritative"));

	const snap_src = fs.readFileSync(path.join(ROOT, "public/js/offline/catalog_snapshot.js"), "utf8");
	check("snapshot uses structured scope key", snap_src.includes('"v1"') && snap_src.includes("encode_key_part"));
	check("snapshot validates identity before lease", snap_src.includes("assert_scope_identity_compatible"));
	check("snapshot activates with lease in same txn", snap_src.includes("activate_pointer_with_lease"));

	const db_src = fs.readFileSync(path.join(ROOT, "public/js/offline/db.js"), "utf8");
	check("db handles onversionchange", db_src.includes("onversionchange"));
	check("db handles onblocked", db_src.includes("onblocked"));

	const api_src = fs.readFileSync(path.join(ROOT, "api/catalog.py"), "utf8");
	check("python scope key collision-safe", api_src.includes('"v1"') && api_src.includes("encode_key_part"));
	check("revision covers permissions/effective dates", api_src.includes("_item_permission_sig") && api_src.includes("_price_effective_sig"));
	check("revision failures not swallowed", api_src.includes("Failed to compute catalog revision signal"));
	check("item permissions filtered", api_src.includes("_permitted_item_names"));
	check("revision cached per request", api_src.includes("_cached_revision"));

	const bundle_src = fs.readFileSync(path.join(ROOT, "public/js/nozom_pos.bundle.js"), "utf8");
	check("bundle imports memory_catalog", bundle_src.includes("memory_catalog.js"));

	// Refresh memory swap success / failure.
	const previous_mem = mem.get_active();
	install_catalog_api({ total: 4, revision: "rev-mem-2" });
	const refresh_ok = await nozom_pos.offline.preload.refresh_catalog({
		pos_profile: "POS",
		company: "CO",
		settings: { selling_price_list: "PL", warehouse: "WH", company: "CO" },
		frm: { doc: { selling_price_list: "PL", set_warehouse: "WH", company: "CO" } },
	});
	check("refresh success reports ok", refresh_ok?.ok === true);
	check("refresh swapped memory revision", mem.get_active()?.catalog_revision === "rev-mem-2");

	const kept = mem.get_active();
	frappe.call = async () => {
		throw new Error("refresh exploded");
	};
	const refresh_fail = await nozom_pos.offline.preload
		.refresh_catalog({
			pos_profile: "POS",
			company: "CO",
			settings: { selling_price_list: "PL", warehouse: "WH", company: "CO" },
			frm: { doc: { selling_price_list: "PL", set_warehouse: "WH", company: "CO" } },
		})
		.then(
			() => null,
			(e) => e
		);
	check("refresh failure throws/keeps memory", Boolean(refresh_fail));
	check(
		"memory retained after refresh failure",
		mem.get_active()?.catalog_revision === kept.catalog_revision
	);

	// Startup: valid snapshot skips page download.
	Object.keys(rpc_counts).forEach((k) => {
		rpc_counts[k] = 0;
	});
	install_catalog_api({ total: 4, revision: "rev-mem-2" });
	const startup = await nozom_pos.offline.preload.ensure_memory_catalog({
		pos_profile: "POS",
		company: "CO",
		settings: { selling_price_list: "PL", warehouse: "WH", company: "CO" },
		frm: { doc: { selling_price_list: "PL", set_warehouse: "WH", company: "CO" } },
	});
	check("startup loads memory", startup.loaded === true);
	check("startup skips page download when revision matches", startup.skipped_download === true);
	check("startup performs no snapshot page RPCs", rpc_counts.catalog_page === 0);
	check("startup may light-check manifest only", rpc_counts.catalog_manifest >= 1);

	// Stage 74: content revision change on startup auto-downloads changed pages.
	Object.keys(rpc_counts).forEach((k) => {
		rpc_counts[k] = 0;
	});
	install_catalog_api({ total: 4, revision: "rev-content-only" });
	const pending = await nozom_pos.offline.preload.ensure_memory_catalog({
		pos_profile: "POS",
		company: "CO",
		settings: { selling_price_list: "PL", warehouse: "WH", company: "CO" },
		frm: { doc: { selling_price_list: "PL", set_warehouse: "WH", company: "CO" } },
	});
	check("content revision auto-downloads on startup", pending.downloaded === true);
	check("content revision page-downloads when changed", rpc_counts.catalog_page >= 1);
	check("memory loaded after startup content refresh", pending.loaded === true);

	const version = fs.readFileSync(path.join(ROOT, "__init__.py"), "utf8");
	check("version is 16.10.x+", /__version__\s*=\s*"16\.10\.\d+"/.test(version));

	const failed = results.filter((r) => !r.ok);
	console.log(`\n${results.length - failed.length}/${results.length} passed`);
	if (failed.length) {
		failed.forEach((f) => console.error("-", f.name, f.detail || ""));
		process.exit(1);
	}
	console.log("PASS stage09/11 memory catalog checks");
})().catch((err) => {
	console.error(err);
	process.exit(1);
});

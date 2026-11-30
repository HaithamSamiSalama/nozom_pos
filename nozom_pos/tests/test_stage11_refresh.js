/**
 * Stage 11 — Refresh Items button + manual update policy + source-audit regressions.
 * Run: node nozom_pos/tests/test_stage11_refresh.js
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
	boot: { sitename: "nozom.local" },
	call: async () => ({ message: {} }),
	utils: {
		escape_html: (v) => String(v ?? ""),
		icon: () => "<svg></svg>",
	},
	show_alert: () => {},
};
global.window = global;
global.location = { hostname: "nozom.local" };
global.navigator = {};
global.document = {
	fullscreenElement: null,
	documentElement: {},
	addEventListener: () => {},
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
	"public/js/offline/catalog_snapshot.js",
	"public/js/offline/catalog_cache.js",
	"public/js/offline/memory_catalog.js",
	"public/js/offline/preload.js",
	"public/js/offline/status_ui.js",
]) {
	const full = path.join(ROOT, rel);
	vm.runInThisContext(fs.readFileSync(full, "utf8"), { filename: full });
}

const snap = nozom_pos.offline.catalog_snapshot;
const mem = nozom_pos.offline.memory_catalog;
const preload = nozom_pos.offline.preload;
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

const groups_v1 = [
	{ name: "All Item Groups", parent_item_group: "", is_group: 1, lft: 1, rgt: 8 },
	{ name: "Snacks", parent_item_group: "All Item Groups", is_group: 0, lft: 2, rgt: 3 },
	{ name: "Drinks", parent_item_group: "All Item Groups", is_group: 0, lft: 4, rgt: 5 },
	{ name: "DeletedSoon", parent_item_group: "All Item Groups", is_group: 0, lft: 6, rgt: 7 },
];
const groups_v2 = [
	{ name: "All Item Groups", parent_item_group: "", is_group: 1, lft: 1, rgt: 6 },
	{ name: "Snacks", parent_item_group: "All Item Groups", is_group: 0, lft: 2, rgt: 3 },
	{ name: "Drinks", parent_item_group: "All Item Groups", is_group: 0, lft: 4, rgt: 5 },
];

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
			{ uom: "Box", price_list_rate: opts.box_price != null ? opts.box_price : 100, currency: "AED" },
		],
		price_list_rate: opts.price != null ? opts.price : 10,
		currency: "AED",
		barcode: opts.barcode || "",
		barcodes: opts.barcodes || [],
		ambiguous_barcodes: opts.ambiguous_barcodes || [],
		actual_qty: opts.actual_qty != null ? opts.actual_qty : 5,
	};
}

let catalog_state = {
	revision: "rev-1",
	eligibility: "elig-1",
	items: [
		make_item("ITEM-A", {
			item_name: "Alpha Old",
			price: 10,
			barcode: "BC-NOS",
			barcodes: [
				{ barcode: "BC-NOS", uom: "Nos" },
				{ barcode: "BC-BOX", uom: "Box" },
			],
		}),
		make_item("ITEM-B", {
			item_name: "Beta",
			price: 20,
			item_group: "Drinks",
			barcode: "ZERO",
			barcodes: [{ barcode: "ZERO", uom: "Nos" }],
			price: 0,
			item_prices: [{ uom: "Nos", price_list_rate: 0, currency: "AED" }],
		}),
		make_item("ITEM-C", {
			item_name: "Will Delete",
			price: 30,
			item_group: "DeletedSoon",
		}),
	],
	groups: groups_v1,
	deny: false,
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
			const now = Date.now();
			return {
				message: {
					schema_version: 2,
					catalog_revision: catalog_state.revision,
					eligibility_revision: catalog_state.eligibility,
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					total_count: catalog_state.items.length,
					group_count: catalog_state.groups.length,
					item_group_mode: "unrestricted",
					hide_unavailable_items: catalog_state.hide_unavailable || 0,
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
			const items = catalog_state.items;
			return {
				message: {
					schema_version: 2,
					catalog_revision: catalog_state.revision,
					eligibility_revision: catalog_state.eligibility,
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					pos_profile: "POS",
					company: "CO",
					warehouse: "WH",
					price_list: "PL",
					site: "nozom.local",
					user: "cashier@example.com",
					hide_unavailable_items: catalog_state.hide_unavailable || 0,
					item_group_mode: "unrestricted",
					start: 0,
					page_length: 100,
					total_count: items.length,
					page_count: items.length,
					barcode_count_page: items.reduce((n, it) => n + (it.barcodes?.length || 0), 0),
					has_more: false,
					items,
					item_groups: catalog_state.groups,
					group_count: catalog_state.groups.length,
				},
			};
		}
		return { message: {} };
	};
}

function controller() {
	return {
		pos_profile: "POS",
		company: "CO",
		settings: { selling_price_list: "PL", warehouse: "WH", company: "CO" },
		frm: { doc: { selling_price_list: "PL", set_warehouse: "WH", company: "CO" } },
		item_selector: null,
	};
}

(async () => {
	// --- Source contracts ---
	const status_src = fs.readFileSync(path.join(ROOT, "public/js/offline/status_ui.js"), "utf8");
	check("refresh button label EN present", status_src.includes('"Refresh Items"'));
	check("refresh success EN present", status_src.includes('"Items updated successfully"'));
	check("refresh failure EN present", status_src.includes("Previous catalog kept"));
	check("offline disable present", status_src.includes("unavailable offline"));
	check("progress uses received/total", status_src.includes("Updating items… {0}/{1}"));
	check("duplicate in-flight guard", status_src.includes("refresh_in_flight"));
	check("calls refresh_items_catalog", status_src.includes("refresh_items_catalog"));
	check("status_ui has single button markup", (status_src.match(/nozom-refresh-items-btn/g) || []).length >= 1);

	const ar = fs.readFileSync(path.join(ROOT, "translations/ar.csv"), "utf8");
	check("Arabic Refresh Items", ar.includes("تحديث الأصناف"));
	check("Arabic success", ar.includes("تم تحديث الأصناف بنجاح"));
	check("Arabic updating", ar.includes("جاري تحديث الأصناف"));

	const scss = fs.readFileSync(path.join(ROOT, "public/scss/nozom_pos.bundle.scss"), "utf8");
	check("SCSS refresh button", scss.includes(".nozom-refresh-items-btn"));
	check("SCSS RTL refresh", scss.includes('[dir="rtl"] .nozom-refresh-items-btn'));

	const api_src = fs.readFileSync(path.join(ROOT, "api/catalog.py"), "utf8");
	check("price sig omits unconditional today token", !/_price_effective_sig[\s\S]*?return[^\n]*today/.test(api_src));
	check("eligibility revision separated", api_src.includes("compute_eligibility_revision"));
	check("item content deletion signal", api_src.includes("_item_content_sig"));
	check("request-local cache disclaimer", api_src.includes("NOT cross-request caching"));

	const snap_src = fs.readFileSync(path.join(ROOT, "public/js/offline/catalog_snapshot.js"), "utf8");
	check("no mock-accommodating queueMicrotask oncomplete", !/queueMicrotask\(\s*\(\)\s*=>\s*\{?\s*tx\.oncomplete/.test(snap_src));
	check("atomic assert_lease_still_held", snap_src.includes("function assert_lease_still_held"));
	check("cleanup protects in-progress download", snap_src.includes("Protect newer in-progress"));

	const selector_src = fs.readFileSync(path.join(ROOT, "public/js/pos_item_selector.js"), "utf8");
	check("selector exact scope gate", selector_src.includes("is_ready_for_scope"));
	check("deleted group falls back to All Items", selector_src.includes("group_names.has"));

	// --- Functional: seed + refresh success ---
	install_api();
	const seeded = await snap.refresh_catalog({ ...SCOPE, pos_profile: "POS" });
	check("initial catalog activates", seeded.status === "complete");
	await mem.load_from_active_snapshot(SCOPE);
	check("memory ready for exact scope", mem.is_ready_for_scope(SCOPE_KEY) === true);
	check(
		"wrong scope memory blocked",
		mem.is_ready_for_scope(snap.scope_key({ ...SCOPE, user: "other@example.com" })) === false
	);

	const meta1 = await snap.get_active_meta(SCOPE_KEY);
	const ts1 = meta1.last_successful_sync_at;

	const cart = {
		items: [{ item_code: "ITEM-A", item_name: "Alpha Old", price_list_rate: 10, qty: 2 }],
	};

	catalog_state = {
		revision: "rev-2",
		eligibility: "elig-1",
		hide_unavailable: 0,
		groups: groups_v2,
		items: [
			make_item("ITEM-A", {
				item_name: "Alpha New",
				price: 15,
				barcode: "BC-NOS",
				barcodes: [
					{ barcode: "BC-NOS", uom: "Nos" },
					{ barcode: "BC-BOX", uom: "Box" },
				],
			}),
			make_item("ITEM-B", {
				item_name: "Beta",
				price: 0,
				item_group: "Drinks",
				barcode: "ZERO",
				barcodes: [{ barcode: "ZERO", uom: "Nos" }],
				item_prices: [{ uom: "Nos", price_list_rate: 0, currency: "AED" }],
			}),
			make_item("ITEM-D", { item_name: "Delta New", price: 40, item_group: "Snacks" }),
		],
	};

	const progress = [];
	const outcome = await preload.refresh_items_catalog(controller(), {
		on_progress: (p) => progress.push(p),
		on_success: async () => {
			/* selector hook exercised separately */
		},
	});
	check("refresh success ok", outcome?.ok === true);
	check("progress reported with totals", progress.some((p) => cint(p.total) > 0));
	check("memory name updated", mem.search({ search_term: "ITEM-A" }).items[0]?.item_name === "Alpha New");
	check("memory price updated", flt(mem.search({ search_term: "ITEM-A" }).items[0]?.price_list_rate) === 15);
	check("new item appears", mem.search({ search_term: "ITEM-D" }).items.length === 1);
	check("deleted item disappears", mem.search({ search_term: "ITEM-C" }).items.length === 0);
	check("cart prices untouched by refresh", cart.items[0].price_list_rate === 10 && cart.items[0].item_name === "Alpha Old");

	const meta2 = await snap.get_active_meta(SCOPE_KEY);
	check("timestamp updates only on success", Boolean(meta2.last_successful_sync_at) && meta2.last_successful_sync_at !== ts1);

	// Alternate barcode UOM + zero price.
	const box = mem.lookup_barcode("BC-BOX");
	check(
		"alternate barcode resolves Box UOM",
		box.status === "exact" && box.item?.uom === "Box" && flt(box.item.conversion_factor) === 12
	);
	check("alternate barcode Box price", flt(box.item?.price_list_rate) === 100);
	const zero = mem.lookup_barcode("ZERO");
	check("explicit zero price kept", zero.status === "exact" && flt(zero.item?.price_list_rate) === 0);

	const search_box = mem.search({ search_term: "BC-BOX", barcode_mode: true });
	check(
		"search preserves barcode UOM",
		search_box.items[0]?.uom === "Box" && search_box.uom === "Box"
	);

	// Failed refresh preserves catalog + timestamp.
	const kept_rev = mem.get_active()?.catalog_revision;
	const ts_kept = (await snap.get_active_meta(SCOPE_KEY)).last_successful_sync_at;
	frappe.call = async () => {
		throw new Error("network boom");
	};
	const fail = await preload.refresh_items_catalog(controller()).then(
		() => null,
		(e) => e
	);
	check("failed refresh throws/rejects", Boolean(fail));
	check("failed refresh keeps memory revision", mem.get_active()?.catalog_revision === kept_rev);
	check(
		"failed refresh keeps timestamp",
		(await snap.get_active_meta(SCOPE_KEY)).last_successful_sync_at === ts_kept
	);

	// Auth denial fail-closed.
	install_api();
	catalog_state.deny = true;
	const denied = await preload.ensure_memory_catalog(controller());
	check("permission denial blocks unauthorized use", denied.authorization_denied === true);
	check("auth denial clears memory", !mem.get_active()?.snapshot_id);
	catalog_state.deny = false;

	// Re-seed after auth clear.
	install_api();
	catalog_state.revision = "rev-3";
	catalog_state.eligibility = "elig-1";
	await snap.refresh_catalog({ ...SCOPE, pos_profile: "POS" });
	await mem.load_from_active_snapshot(SCOPE);

	// Stage 74: content revision change on startup → automatic download.
	catalog_state.revision = "rev-4";
	const pending = await preload.ensure_memory_catalog(controller());
	check("startup auto-downloads content revision change", pending.downloaded === true && pending.auto_startup_refresh === true);

	// Eligibility change may refresh.
	catalog_state.revision = "rev-5";
	catalog_state.eligibility = "elig-2";
	const elig = await preload.ensure_memory_catalog(controller());
	check("eligibility change triggers security refresh", elig.downloaded === true);

	// Concurrent refresh ownership: same promise dedupe.
	install_api();
	catalog_state.revision = "rev-6";
	const p1 = snap.refresh_catalog({ ...SCOPE, pos_profile: "POS" });
	const p2 = snap.refresh_catalog({ ...SCOPE, pos_profile: "POS" });
	check("concurrent refresh same promise", p1 === p2);
	await p1;

	// Offline refresh skipped.
	nozom_pos.offline.network.is_online = () => false;
	const offline = await preload.refresh_items_catalog(controller());
	check("offline refresh skipped", offline?.skipped === true);
	nozom_pos.offline.network.is_online = () => true;

	// status_ui exposes refresh trigger + offline state (markup is a single template).
	check(
		"refresh button renders once in template",
		(status_src.match(/class="nozom-refresh-items-btn"/g) || []).length === 1
	);
	global.cur_pos = controller();
	status_ui.update({ online: false });
	check("status reports offline state", status_ui.get_state().online === false);
	status_ui.update({ online: true, catalog_refreshing: true });
	check("status reports refreshing state", status_ui.get_state().catalog_refreshing === true);

	const version = fs.readFileSync(path.join(ROOT, "__init__.py"), "utf8");
	check("version is 16.10.x+", /__version__\s*=\s*"16\.10\.\d+"/.test(version));

	const failed = results.filter((r) => !r.ok);
	console.log(`\n${results.length - failed.length}/${results.length} passed`);
	if (failed.length) {
		failed.forEach((f) => console.error("-", f.name, f.detail || ""));
		process.exit(1);
	}
	console.log("PASS stage11 refresh items checks");
})().catch((err) => {
	console.error(err);
	process.exit(1);
});

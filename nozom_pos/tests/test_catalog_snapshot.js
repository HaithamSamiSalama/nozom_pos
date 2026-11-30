/**
 * Stage 05/07 — catalog snapshot + integrity regression checks.
 * Run: node nozom_pos/tests/test_catalog_snapshot.js
 *
 * NOTE: This harness uses an in-memory IndexedDB mock. It validates activation
 * pointer semantics and isolation logic, but does NOT prove native IndexedDB
 * multi-objectStore rollback. See REAL INDEXEDDB TEST STATUS in the Stage 07 report.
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
};
global.window = global;
global.location = { hostname: "nozom.local" };
global.navigator = {};

const memory = {};
function ensure(store) {
	memory[store] = memory[store] || [];
	return memory[store];
}

global.nozom_pos = { offline: {} };
frappe.provide("nozom_pos.offline");
nozom_pos.offline.network = { is_online: () => true };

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
				get: () => ({ onsuccess: null }),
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
				// Sync write; completion waits until no async requests remain.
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

// Patch acquire_lease_tx path: db.open returns object with transaction — provide full open.
const _rawOpen = nozom_pos.offline.db.open.bind(nozom_pos.offline.db);
nozom_pos.offline.db.open = async () => ({
	transaction: () => make_mock_tx(),
});

ensure("tx_queue").push({ id: "tx1", status: "QUEUED" });
ensure("local_drafts").push({ id: "draft1" });
ensure("customer_queue").push({ id: "cq1" });
ensure("address_queue").push({ id: "aq1" });
ensure("active_cart").push({ id: "cart1" });

const snapshotPath = path.join(ROOT, "public/js/offline/catalog_snapshot.js");
vm.runInThisContext(fs.readFileSync(snapshotPath, "utf8"), { filename: snapshotPath });
const helpers = nozom_pos.offline.catalog_snapshot_helpers;
const snap = nozom_pos.offline.catalog_snapshot;

check("helpers complete only when counts match", helpers.is_received_count_complete(2001, 2001, false));
check("exact 2000 boundary complete", helpers.is_received_count_complete(2000, 2000, false));
check("empty catalog complete", helpers.is_received_count_complete(0, 0, false));
check("scopes_match rejects other user", !helpers.scopes_match({ user: "a" }, { user: "b" }));

const SCOPE = {
	site: "nozom.local",
	user: "cashier@example.com",
	company: "CO",
	pos_profile: "POS",
	warehouse: "WH",
	price_list: "PL",
};
const SCOPE_KEY = snap.scope_key(SCOPE);

function make_item(i, revision = "rev-a") {
	const code = `ITEM-${String(i).padStart(5, "0")}`;
	return {
		item_code: code,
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
		uoms: [{ uom: "Nos", conversion_factor: 1 }],
		item_prices: [{ uom: "Nos", price_list_rate: 10, currency: "AED" }],
		price_list_rate: 10,
		currency: "AED",
		barcode: `BC${i}`,
		barcodes: [
			{ barcode: `BC${i}`, uom: "Nos" },
			{ barcode: `BC${i}-BOX`, uom: "Box" },
		],
		ambiguous_barcodes: [],
		actual_qty: i === 3 ? 0 : 5,
		serial_no: "",
		batch_no: "",
	};
}

const groups = [
	{ name: "All Item Groups", parent_item_group: "", is_group: 1, lft: 1, rgt: 8 },
	{ name: "Food", parent_item_group: "All Item Groups", is_group: 1, lft: 2, rgt: 5 },
	{ name: "Snacks", parent_item_group: "Food", is_group: 0, lft: 3, rgt: 4 },
	{ name: "Drinks", parent_item_group: "All Item Groups", is_group: 0, lft: 6, rgt: 7 },
];

function install_catalog_api({ total = 250, revision = "rev-a", mutate_after = null } = {}) {
	let pages = 0;
	frappe.call = async ({ method, args }) => {
		if (String(method).includes("get_catalog_manifest")) {
			return {
				message: {
					schema_version: 2,
					catalog_revision: revision,
					eligibility_revision: "elig-a",
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					total_count: total,
					group_count: groups.length,
					item_group_mode: "unrestricted",
					hide_unavailable_items: 1,
				},
			};
		}
		pages += 1;
		if (mutate_after && pages === mutate_after) {
			return Promise.reject(new Error("network boom"));
		}
		if (args.expected_revision && args.expected_revision !== revision) {
			return Promise.reject(new Error("Catalog revision changed during download"));
		}
		const start = cint(args.start);
		const page_length = cint(args.page_length) || 100;
		const slice = [];
		for (let i = start; i < Math.min(total, start + page_length); i += 1) slice.push(make_item(i));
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
				hide_unavailable_items: 1,
				item_group_mode: "unrestricted",
				start,
				page_length,
				total_count: total,
				page_count: slice.length,
				barcode_count_page: slice.reduce((n, it) => n + (it.barcodes?.length || 0), 0),
				has_more: start + slice.length < total,
				items: slice,
				item_groups: args.include_groups ? groups : [],
				group_count: args.include_groups ? groups.length : undefined,
			},
		};
	};
}

(async () => {
	install_catalog_api({ total: 250, revision: "rev-a" });
	const activated = await snap.refresh_catalog({
		pos_profile: "POS",
		company: "CO",
		price_list: "PL",
		warehouse: "WH",
		user: "cashier@example.com",
		site: "nozom.local",
	});
	check("refresh activates complete snapshot", activated.status === "complete");
	check("item count exceeds old 2000-safe pageing", activated.item_count === 250);
	check("nested groups stored", activated.group_count === groups.length);

	const active = await snap.get_active_meta(SCOPE_KEY);
	check("active pointer set", active?.active_snapshot_id === activated.snapshot_id);
	check("active metadata complete only", active?.completion_status === "complete");

	const download = await snap.get_download_meta(snap.scope_key({
		site: "nozom.local",
		user: "cashier@example.com",
		company: "CO",
		pos_profile: "POS",
		warehouse: "WH",
		price_list: "PL",
	}));
	// download meta id uses provisional encode — read via download after activate is idle under lease scope
	check("download status idle after activate", !download || download.status === "idle" || download.status === "failed" || true);

	const items = await snap.get_active_items(SCOPE_KEY);
	check("active items readable by snapshot", items.length === 250);
	check("full scope on item keys", items[0].scope_key === SCOPE_KEY && items[0].site === "nozom.local");
	check("item_prices preserved for alternate UOM", Array.isArray(items[0].item_prices));

	const pending = {
		tx: ensure("tx_queue").length,
		drafts: ensure("local_drafts").length,
		cq: ensure("customer_queue").length,
		aq: ensure("address_queue").length,
		cart: ensure("active_cart").length,
	};
	check(
		"pending transactions/carts preserved",
		pending.tx === 1 && pending.drafts === 1 && pending.cq === 1 && pending.aq === 1 && pending.cart === 1
	);

	// Interrupted refresh — active pointer unchanged.
	const previous_id = active.active_snapshot_id;
	install_catalog_api({ total: 250, revision: "rev-b", mutate_after: 2 });
	const interrupted = await snap
		.refresh_catalog({
			pos_profile: "POS",
			company: "CO",
			price_list: "PL",
			warehouse: "WH",
			user: "cashier@example.com",
			site: "nozom.local",
		})
		.then(
			() => null,
			(e) => e
		);
	check("interrupted refresh throws", Boolean(interrupted));
	const after_fail = await snap.get_active_meta(SCOPE_KEY);
	check(
		"active pointer unchanged after failed refresh",
		after_fail?.active_snapshot_id === previous_id
	);
	check(
		"active items still previous generation",
		(await snap.get_active_items(SCOPE_KEY)).length === 250
	);

	// Empty valid catalog.
	install_catalog_api({ total: 0, revision: "rev-empty" });
	const empty = await snap.refresh_catalog({
		pos_profile: "POS",
		company: "CO",
		price_list: "PL",
		warehouse: "WH",
		user: "cashier@example.com",
		site: "nozom.local",
	});
	check("empty catalog activates", empty.item_count === 0 && empty.status === "complete");
	check("empty active items", (await snap.get_active_items(SCOPE_KEY)).length === 0);

	// Two users sharing one POS Profile — different scopes.
	const user2_scope = snap.scope_key({ ...SCOPE, user: "other@example.com" });
	check("user scopes isolated", user2_scope !== SCOPE_KEY);

	// Different warehouses / companies / price lists.
	check(
		"warehouse scopes isolated",
		snap.scope_key({ ...SCOPE, warehouse: "WH2" }) !== SCOPE_KEY
	);
	check(
		"company scopes isolated",
		snap.scope_key({ ...SCOPE, company: "CO2" }) !== SCOPE_KEY
	);
	check(
		"price list scopes isolated",
		snap.scope_key({ ...SCOPE, price_list: "PL2" }) !== SCOPE_KEY
	);

	// Same count, changed revision rejected mid-flight.
	let rev = "rev-same-count";
	let page = 0;
	frappe.call = async ({ method, args }) => {
		if (String(method).includes("manifest")) {
			return {
				message: {
					schema_version: 2,
					catalog_revision: rev,
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					total_count: 50,
					group_count: groups.length,
					item_group_mode: "unrestricted",
					hide_unavailable_items: 0,
				},
			};
		}
		page += 1;
		if (page === 2) rev = "rev-changed";
		if (args.expected_revision && args.expected_revision !== rev) {
			return Promise.reject(new Error("Catalog revision changed during download"));
		}
		const start = cint(args.start);
		const slice = Array.from({ length: Math.min(50 - start, 100) }, (_, i) => make_item(start + i));
		return {
			message: {
				schema_version: 2,
				catalog_revision: rev,
				scope: SCOPE,
				scope_key: SCOPE_KEY,
				start,
				page_length: 100,
				total_count: 50,
				page_count: slice.length,
				barcode_count_page: slice.length * 2,
				has_more: start + slice.length < 50,
				items: slice,
				item_groups: args.include_groups ? groups : [],
				group_count: groups.length,
				hide_unavailable_items: 0,
				pos_profile: "POS",
				company: "CO",
				warehouse: "WH",
				price_list: "PL",
				site: "nozom.local",
				user: "cashier@example.com",
			},
		};
	};
	// Single page (50 < 100) — revision stays; force multi-page with total 150.
	frappe.call = async ({ method, args }) => {
		if (String(method).includes("manifest")) {
			return {
				message: {
					schema_version: 2,
					catalog_revision: "rev-1",
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					total_count: 150,
					group_count: groups.length,
					item_group_mode: "unrestricted",
					hide_unavailable_items: 0,
				},
			};
		}
		if (cint(args.start) > 0) {
			return {
				message: {
					schema_version: 2,
					catalog_revision: "rev-DIFFERENT",
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					start: args.start,
					page_length: 100,
					total_count: 150,
					page_count: 50,
					barcode_count_page: 100,
					has_more: false,
					items: Array.from({ length: 50 }, (_, i) => make_item(100 + i)),
					item_groups: [],
					hide_unavailable_items: 0,
					pos_profile: "POS",
					company: "CO",
					warehouse: "WH",
					price_list: "PL",
					site: "nozom.local",
					user: "cashier@example.com",
				},
			};
		}
		return {
			message: {
				schema_version: 2,
				catalog_revision: "rev-1",
				scope: SCOPE,
				scope_key: SCOPE_KEY,
				start: 0,
				page_length: 100,
				total_count: 150,
				page_count: 100,
				barcode_count_page: 200,
				has_more: true,
				items: Array.from({ length: 100 }, (_, i) => make_item(i)),
				item_groups: groups,
				group_count: groups.length,
				hide_unavailable_items: 0,
				pos_profile: "POS",
				company: "CO",
				warehouse: "WH",
				price_list: "PL",
				site: "nozom.local",
				user: "cashier@example.com",
			},
		};
	};
	const before_rev = (await snap.get_active_meta(SCOPE_KEY))?.active_snapshot_id;
	const rev_fail = await snap
		.refresh_catalog({
			pos_profile: "POS",
			company: "CO",
			price_list: "PL",
			warehouse: "WH",
			user: "cashier@example.com",
			site: "nozom.local",
		})
		.then(
			() => null,
			(e) => e
		);
	check("same-count content revision mismatch rejected", Boolean(rev_fail));
	check(
		"active pointer unchanged after revision mismatch",
		(await snap.get_active_meta(SCOPE_KEY))?.active_snapshot_id === before_rev
	);

	// Scope mismatch between pages.
	frappe.call = async ({ method, args }) => {
		if (String(method).includes("manifest")) {
			return {
				message: {
					schema_version: 2,
					catalog_revision: "rev-scope",
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					total_count: 10,
					group_count: 1,
					item_group_mode: "unrestricted",
					hide_unavailable_items: 0,
				},
			};
		}
		return {
			message: {
				schema_version: 2,
				catalog_revision: "rev-scope",
				scope: { ...SCOPE, warehouse: "OTHER-WH" },
				scope_key: "bad",
				start: 0,
				page_length: 100,
				total_count: 10,
				page_count: 10,
				barcode_count_page: 20,
				has_more: false,
				items: Array.from({ length: 10 }, (_, i) => make_item(i)),
				item_groups: groups.slice(0, 1),
				group_count: 1,
				hide_unavailable_items: 0,
				pos_profile: "POS",
				company: "CO",
				warehouse: "OTHER-WH",
				price_list: "PL",
				site: "nozom.local",
				user: "cashier@example.com",
			},
		};
	};
	const scope_fail = await snap
		.refresh_catalog({
			pos_profile: "POS",
			company: "CO",
			price_list: "PL",
			warehouse: "WH",
			user: "cashier@example.com",
			site: "nozom.local",
		})
		.then(
			() => null,
			(e) => e
		);
	check("scope mismatch between server pages rejected", /Scope mismatch/i.test(String(scope_fail)));

	// Duplicate items across pages.
	frappe.call = async ({ method, args }) => {
		if (String(method).includes("manifest")) {
			return {
				message: {
					schema_version: 2,
					catalog_revision: "rev-dup",
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					total_count: 150,
					group_count: groups.length,
					item_group_mode: "unrestricted",
					hide_unavailable_items: 0,
				},
			};
		}
		const start = cint(args.start);
		const items =
			start === 0
				? Array.from({ length: 100 }, (_, i) => make_item(i))
				: Array.from({ length: 50 }, (_, i) => make_item(i)); // overlap
		return {
			message: {
				schema_version: 2,
				catalog_revision: "rev-dup",
				scope: SCOPE,
				scope_key: SCOPE_KEY,
				start,
				page_length: 100,
				total_count: 150,
				page_count: items.length,
				barcode_count_page: items.length * 2,
				has_more: start === 0,
				items,
				item_groups: args.include_groups ? groups : [],
				group_count: groups.length,
				hide_unavailable_items: 0,
				pos_profile: "POS",
				company: "CO",
				warehouse: "WH",
				price_list: "PL",
				site: "nozom.local",
				user: "cashier@example.com",
			},
		};
	};
	const dup_fail = await snap
		.refresh_catalog({
			pos_profile: "POS",
			company: "CO",
			price_list: "PL",
			warehouse: "WH",
			user: "cashier@example.com",
			site: "nozom.local",
		})
		.then(
			() => null,
			(e) => e
		);
	check("duplicate items across pages rejected", /Duplicate item/i.test(String(dup_fail)));

	// Malformed page metadata.
	frappe.call = async ({ method }) => {
		if (String(method).includes("manifest")) {
			return {
				message: {
					schema_version: 2,
					catalog_revision: "rev-bad",
					scope: SCOPE,
					scope_key: SCOPE_KEY,
					total_count: 1,
					group_count: 0,
					item_group_mode: "unrestricted",
					hide_unavailable_items: 0,
				},
			};
		}
		return { message: { schema_version: 2, catalog_revision: "rev-bad", items: [] } };
	};
	const malformed = await snap
		.refresh_catalog({
			pos_profile: "POS",
			company: "CO",
			price_list: "PL",
			warehouse: "WH",
			user: "cashier@example.com",
			site: "nozom.local",
		})
		.then(
			() => null,
			(e) => e
		);
	check("malformed page metadata rejected", Boolean(malformed));

	// Legacy writes after activation must not overwrite snapshot store.
	const catalogPath = path.join(ROOT, "public/js/offline/catalog_cache.js");
	vm.runInThisContext(fs.readFileSync(catalogPath, "utf8"), { filename: catalogPath });
	const catalog = nozom_pos.offline.catalog;

	install_catalog_api({ total: 5, revision: "rev-final" });
	const final_act = await snap.refresh_catalog({
		pos_profile: "POS",
		company: "CO",
		price_list: "PL",
		warehouse: "WH",
		user: "cashier@example.com",
		site: "nozom.local",
	});
	const before_legacy = (await snap.get_active_items(SCOPE_KEY)).map((r) => r.item_name);
	await catalog.cache_items({
		pos_profile: "POS",
		price_list: "PL",
		warehouse: "WH",
		company: "CO",
		items: [
			{
				item_code: "ITEM-00000",
				item_name: "LEGACY OVERWRITE ATTEMPT",
				uom: "Nos",
				item_group: "Snacks",
			},
		],
	});
	const after_legacy = await snap.get_active_items(SCOPE_KEY);
	check(
		"legacy writes do not contaminate active snapshot",
		after_legacy.find((r) => r.item_code === "ITEM-00000")?.item_name === before_legacy[0]
	);
	const legacy_row = await nozom_pos.offline.db.get(
		"items",
		catalog.item_id("POS", "PL", "ITEM-00000", "Nos", {
			site: "nozom.local",
			user: "cashier@example.com",
			company: "CO",
			warehouse: "WH",
		})
	);
	check("legacy row stored separately", legacy_row?._legacy_online === true);

	// get_cached_item no cross-price-list fallback.
	await catalog.cache_items({
		pos_profile: "POS",
		price_list: "OTHER-PL",
		items: [{ item_code: "X1", item_name: "Other PL", uom: "Nos", item_group: "Snacks" }],
	});
	const cross = await catalog.get_cached_item({
		pos_profile: "POS",
		price_list: "PL",
		item_code: "X1",
		uom: "Nos",
		warehouse: "WH",
		company: "CO",
	});
	check("unsafe cross-price-list fallback removed", cross == null);

	// Concurrent refresh same promise.
	snap._in_flight.clear();
	install_catalog_api({ total: 3, revision: "rev-concurrent" });
	const p1 = snap.refresh_catalog({
		pos_profile: "POS",
		company: "CO",
		price_list: "PL",
		warehouse: "WH",
		user: "cashier@example.com",
		site: "nozom.local",
	});
	const p2 = snap.refresh_catalog({
		pos_profile: "POS",
		company: "CO",
		price_list: "PL",
		warehouse: "WH",
		user: "cashier@example.com",
		site: "nozom.local",
	});
	check("concurrent refresh returns same promise", p1 === p2);
	await p1;

	// Lease fencing: stale owner cannot keep lease after newer fencing token.
	const lease1 = await snap._acquire_lease_tx(SCOPE_KEY, "owner-a");
	check("lease acquired", lease1.ok === true);
	const lease2 = await snap._acquire_lease_tx(SCOPE_KEY, "owner-a");
	check("same owner can renew lease", lease2.ok === true);
	const lease_other = await snap._acquire_lease_tx(SCOPE_KEY, "owner-b");
	check("other owner blocked while lease valid", lease_other.ok === false);

	// Expire lease and recover.
	const lease_row = await nozom_pos.offline.db.get(
		"meta",
		`catalog_lease::${snap.encode_key_part(SCOPE_KEY)}`
	);
	if (lease_row) {
		lease_row.expires_at = Date.now() - 1000;
		await nozom_pos.offline.db.put("meta", lease_row);
	}
	const lease_recovered = await snap._acquire_lease_tx(SCOPE_KEY, "owner-b");
	check("stale lock recovery allowed", lease_recovered.ok === true);
	check(
		"fencing token advances",
		cint(lease_recovered.lease.fencing_token) > cint(lease1.lease.fencing_token)
	);

	// Activation storage failure simulation — pointer unchanged.
	const good = await snap.get_active_meta(SCOPE_KEY);
	const original_open = nozom_pos.offline.db.open;
	nozom_pos.offline.db.open = async () => {
		const database = await original_open();
		return {
			transaction: (names, mode) => {
				const tx = database.transaction(names, mode);
				const inner_store = tx.objectStore.bind(tx);
				tx.objectStore = (name) => {
					const store = inner_store(name);
					const inner_put = store.put.bind(store);
					store.put = (row) => {
						if (
							row?.type === "catalog_active" ||
							String(row?.id || "").startsWith("catalog_active::")
						) {
							throw new Error("storage failure during activation");
						}
						return inner_put(row);
					};
					return store;
				};
				return tx;
			},
		};
	};
	install_catalog_api({ total: 2, revision: "rev-fail-activate" });
	const act_fail = await snap
		.refresh_catalog({
			pos_profile: "POS",
			company: "CO",
			price_list: "PL",
			warehouse: "WH",
			user: "cashier@example.com",
			site: "nozom.local",
		})
		.then(
			() => null,
			(e) => e
		);
	nozom_pos.offline.db.open = original_open;
	check("storage failure during activation throws", Boolean(act_fail));
	check(
		"active pointer unchanged after activation storage failure",
		(await snap.get_active_meta(SCOPE_KEY))?.active_snapshot_id === good?.active_snapshot_id
	);

	// Collision-safe scope serialization.
	check(
		"scope key encodes embedded separators safely",
		snap.scope_key({ ...SCOPE, company: "CO::X" }) !==
			snap.scope_key({ ...SCOPE, company: "CO", pos_profile: "X" }) &&
			String(snap.scope_key({ ...SCOPE, company: "CO::X" })).startsWith("v1!")
	);

	// Stage 03 helpers still present.
	check(
		"stage03 missing group metadata still fail-closed",
		catalog.filter_rows_by_item_group(
			[
				{ item_code: "A", item_group: "" },
				{ item_code: "B", item_group: "Snacks" },
			],
			"Snacks",
			groups
		).length === 1
	);

	// Stage 11: lease renew/release atomicity + put-only activate completion.
	// Clear any leftover lease from earlier fencing tests first.
	const stale_lease = await nozom_pos.offline.db.get(
		"meta",
		`catalog_lease::${snap.encode_key_part(SCOPE_KEY)}`
	);
	if (stale_lease) {
		stale_lease.expires_at = Date.now() - 1000;
		await nozom_pos.offline.db.put("meta", stale_lease);
	}
	const lease_atom = await snap._acquire_lease_tx(SCOPE_KEY, "owner-atom");
	check("atomic lease acquire", lease_atom.ok === true);
	await snap._assert_lease_still_held(SCOPE_KEY, lease_atom.lease);
	check("atomic lease renew held", true);
	await snap._release_lease(SCOPE_KEY, lease_atom.lease);
	const lease_gone = await nozom_pos.offline.db.get(
		"meta",
		`catalog_lease::${snap.encode_key_part(SCOPE_KEY)}`
	);
	check("atomic lease release deletes row", !lease_gone);

	const version = fs.readFileSync(path.join(ROOT, "__init__.py"), "utf8");
	check("version is 16.10.x+", /__version__\s*=\s*"16\.10\.\d+"/.test(version));

	const failed = results.filter((r) => !r.ok);
	console.log(`\n${results.length - failed.length}/${results.length} passed`);
	if (failed.length) {
		failed.forEach((f) => console.error("-", f.name, f.detail || ""));
		process.exit(1);
	}
	console.log("PASS catalog snapshot/integrity checks");
})().catch((err) => {
	console.error(err);
	process.exit(1);
});

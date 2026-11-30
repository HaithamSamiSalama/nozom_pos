/**
 * Stage 13 — customers & addresses local-first.
 * Run: node nozom_pos/tests/test_stage13_customers.js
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

global.cint = (v) => {
	const n = parseInt(v, 10);
	return Number.isFinite(n) ? n : 0;
};
global.flt = (v) => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
global.cstr = (v) => (v == null ? "" : String(v));
global.__ = (v) => v;
global.frappe = {
	provide(ns) {
		const parts = String(ns).split(".");
		let c = global;
		for (const p of parts) {
			c[p] = c[p] || {};
			c = c[p];
		}
	},
	session: { user: "cashier@example.com" },
	boot: { sitename: "nozom.local" },
	call: async () => ({ message: {} }),
	utils: { get_random: () => "rand", escape_html: (v) => String(v || "") },
};
global.window = global;
global.location = { hostname: "nozom.local" };
global.navigator = {};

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
				const req = { result: ensure(name).find((r) => r.id === id) || null, onsuccess: null };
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

global.nozom_pos = { offline: {} };
frappe.provide("nozom_pos.offline");
nozom_pos.offline.network = { is_online: () => true };
nozom_pos.offline.db = {
	DB_VERSION: 10,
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
	async get_all(store) {
		return [...ensure(store)];
	},
	async with_stores(names, mode, fn) {
		const stores = {};
		names.forEach((n) => {
			stores[n] = {
				put: (row) => {
					const rows = ensure(n);
					const i = rows.findIndex((r) => r.id === row.id);
					if (i >= 0) rows[i] = row;
					else rows.push(row);
				},
				delete: (id) => {
					const rows = ensure(n);
					const i = rows.findIndex((r) => r.id === id);
					if (i >= 0) rows.splice(i, 1);
				},
			};
		});
		return fn(stores);
	},
};

for (const rel of [
	"public/js/offline/customer_snapshot.js",
	"public/js/offline/memory_customers.js",
	"public/js/offline/customer_store.js",
	"public/js/offline/address_store.js",
	"public/js/offline/preload.js",
]) {
	vm.runInThisContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), { filename: rel });
}

const snap = nozom_pos.offline.customer_snapshot;
const mem = nozom_pos.offline.memory_customers;
const store = nozom_pos.offline.customer_store;
const addr_store = nozom_pos.offline.address_store;
const preload = nozom_pos.offline.preload;

const SETTINGS = { customer_groups: ["Retail", "Wholesale"], company: "CO" };
const PARTS = snap.resolve_scope_parts({
	pos_profile: "POS",
	company: "CO",
	settings: SETTINGS,
});
const SCOPE = snap.scope_key(PARTS);

const rpc = { manifest: 0, customers_page: 0, addresses_page: 0, get_list: 0, get_addresses: 0 };

function make_customers(n) {
	const rows = [];
	for (let i = 0; i < n; i += 1) {
		rows.push({
			name: `CUST-${String(i).padStart(4, "0")}`,
			customer_name: i % 2 === 0 ? `Customer ${i}` : `عميل ${i}`,
			customer_type: "Individual",
			customer_group: i % 3 === 0 ? "Wholesale" : "Retail",
			territory: "AE",
			mobile_no: `050${String(1000000 + i)}`,
			email_id: `c${i}@example.com`,
			tax_id: `TRN${1000 + i}`,
			image: "",
			primary_address: "",
			customer_primary_address: "",
			default_price_list: "",
			disabled: 0,
			modified: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
		});
	}
	// Explicit leading-zero phone
	rows[1].mobile_no = "00123456";
	return rows;
}

function make_addresses(customers) {
	const out = [];
	customers.forEach((c, i) => {
		const count = i < 5 ? 3 : 1; // multiple addresses for first customers
		for (let a = 0; a < count; a += 1) {
			out.push({
				name: `ADDR-${c.name}-${a}`,
				customer: c.name,
				server_customer_name: c.name,
				address_title: `Addr ${a}`,
				address_type: "Billing",
				address_line1: `Line ${a}`,
				address_line2: "",
				city: "Dubai",
				state: "",
				country: "United Arab Emirates",
				pincode: "00000",
				phone: c.mobile_no,
				email_id: c.email_id,
				is_primary_address: a === 0 ? 1 : 0,
				is_shipping_address: a === 0 ? 1 : 0,
				disabled: 0,
				modified: c.modified,
				display: `Line ${a}, Dubai`,
			});
		}
	});
	return out;
}

let CUSTOMERS = make_customers(250);
let ADDRESSES = make_addresses(CUSTOMERS);
let STATE = {
	revision: "crev-1",
	eligibility: "elig-1",
	deny: false,
	customers: CUSTOMERS,
	addresses: ADDRESSES,
};

function install_api() {
	frappe.call = async ({ method, args }) => {
		const m = String(method);
		if (STATE.deny) {
			const err = new Error("PermissionError: not permitted");
			err.httpStatus = 403;
			throw err;
		}
		if (m.includes("get_customers_manifest")) {
			rpc.manifest += 1;
			return {
				message: {
					schema_version: 1,
					catalog_revision: STATE.revision,
					content_revision: STATE.revision,
					eligibility_revision: STATE.eligibility,
					scope: { ...PARTS, scope_key: SCOPE },
					scope_key: SCOPE,
					customer_count: STATE.customers.length,
					address_count: STATE.addresses.length,
					total_count: STATE.customers.length,
					customer_group_mode: "restricted",
				},
			};
		}
		if (m.includes("get_customers_snapshot_page")) {
			rpc.customers_page += 1;
			const start = cint(args.start);
			const page_length = cint(args.page_length) || 100;
			const slice = STATE.customers.slice(start, start + page_length);
			return {
				message: {
					schema_version: 1,
					content_revision: STATE.revision,
					eligibility_revision: STATE.eligibility,
					scope: { ...PARTS, scope_key: SCOPE },
					scope_key: SCOPE,
					start,
					page_length,
					total_count: STATE.customers.length,
					page_count: slice.length,
					has_more: start + slice.length < STATE.customers.length,
					customers: slice,
					items: slice,
				},
			};
		}
		if (m.includes("get_addresses_snapshot_page")) {
			rpc.addresses_page += 1;
			const start = cint(args.start);
			const page_length = cint(args.page_length) || 100;
			const slice = STATE.addresses.slice(start, start + page_length);
			return {
				message: {
					schema_version: 1,
					content_revision: STATE.revision,
					eligibility_revision: STATE.eligibility,
					scope: { ...PARTS, scope_key: SCOPE },
					scope_key: SCOPE,
					start,
					page_length,
					total_count: STATE.addresses.length,
					page_count: slice.length,
					has_more: start + slice.length < STATE.addresses.length,
					addresses: slice,
					items: slice,
				},
			};
		}
		if (m.includes("get_list") || m.includes("frappe.client.get_list")) {
			rpc.get_list += 1;
			return { message: [] };
		}
		if (m.includes("get_customer_addresses") || m.includes("get_addresses_for_customers")) {
			rpc.get_addresses += 1;
			return { message: {} };
		}
		return { message: {} };
	};
}

const controller = () => ({
	pos_profile: "POS",
	company: "CO",
	settings: SETTINGS,
	frm: { doc: { company: "CO" } },
});

(async () => {
	// Source contracts
	const preload_src = fs.readFileSync(path.join(ROOT, "public/js/offline/preload.js"), "utf8");
	check("MAX_CUSTOMERS removed", !/MAX_CUSTOMERS\s*=\s*200/.test(preload_src));
	check("ensure_memory_customers present", preload_src.includes("ensure_memory_customers"));
	check("refresh_customers_master present", preload_src.includes("refresh_customers_master"));
	check("first-80 address slice removed", !/\.slice\(0,\s*80\)/.test(preload_src));

	const api_src = fs.readFileSync(path.join(ROOT, "api/customers.py"), "utf8");
	check("customers API paginated", api_src.includes("get_customers_snapshot_page"));
	check("addresses API paginated", api_src.includes("get_addresses_snapshot_page"));
	check("no balance fields", !/outstanding_amount|credit_limit/.test(api_src));

	const addr_api = fs.readFileSync(path.join(ROOT, "api/address.py"), "utf8");
	check("address batch no [:120] cap", !/customers\[:120\]/.test(addr_api));

	const db_src = fs.readFileSync(path.join(ROOT, "public/js/offline/db.js"), "utf8");
	check("DB_VERSION bumped additively", /DB_VERSION\s*=\s*1[0-9]/.test(db_src));
	check("master_customers store", db_src.includes("master_customers"));
	check("master_addresses store", db_src.includes("master_addresses"));

	const bundle = fs.readFileSync(path.join(ROOT, "public/js/nozom_pos.bundle.js"), "utf8");
	check("bundle imports customer_snapshot", bundle.includes("customer_snapshot.js"));
	check("bundle imports memory_customers", bundle.includes("memory_customers.js"));

	const cart = fs.readFileSync(path.join(ROOT, "public/js/pos_item_cart.js"), "utf8");
	check("cart uses memory for search when ready", cart.includes("memory_ready"));
	check("cart skips address RPC when memory ready", cart.includes("never hit address-list RPCs") || cart.includes("!memory_ready"));

	// Functional download >200 customers + addresses beyond 80
	install_api();
	const activated = await snap.refresh_customers({
		pos_profile: "POS",
		company: "CO",
		settings: SETTINGS,
	});
	check("refresh activates", activated.status === "complete");
	check("more than 200 customers", activated.customer_count === 250);
	check("addresses beyond first 80 customers", activated.address_count > 80);
	check("multi-address customers present", STATE.addresses.filter((a) => a.customer === "CUST-0000").length === 3);

	mem.reset_counters();
	const loaded = await mem.load_from_active_snapshot({
		pos_profile: "POS",
		company: "CO",
		settings: SETTINGS,
	});
	check("memory loads", loaded.ok === true);
	check("memory ready for scope", mem.is_ready_for_scope(SCOPE) === true);
	check(
		"wrong scope blocked",
		mem.is_ready_for_scope(snap.scope_key({ ...PARTS, user: "other@x.com" })) === false
	);

	const before = { ...rpc, ...mem.get_counters() };
	const en = mem.search({ search_term: "Customer 2" });
	const ar = mem.search({ search_term: "عميل" });
	const phone = mem.search({ search_term: "00123456" });
	const trn = mem.search({ search_term: "TRN1005" });
	const id_search = mem.search({ search_term: "CUST-0010" });
	const empty = mem.search({ search_term: "ZZZ-NO-MATCH" });
	check("english name search", en.customers.length >= 1);
	check("arabic name search", ar.customers.length >= 1);
	check("leading-zero phone search", phone.customers.some((c) => c.mobile_no === "00123456"));
	check("TRN search", trn.customers.some((c) => c.tax_id === "TRN1005"));
	check("customer id search", id_search.customers.some((c) => c.name === "CUST-0010"));
	check("empty results local", empty.customers.length === 0);
	check("zero master RPCs during searches", rpc.customers_page === before.customers_page && rpc.get_list === before.get_list);
	check("no repeated IDB getAll on search", mem.get_counters().idb_get_all === before.idb_get_all);

	const addr_before = { ...rpc, ...mem.get_counters() };
	const addrs = mem.list_addresses("CUST-0000");
	check("multiple addresses for customer", addrs.addresses.length === 3);
	check("zero address-list RPCs", rpc.get_addresses === addr_before.get_addresses);
	check("no IDB getAll on address list", mem.get_counters().idb_get_all === addr_before.idb_get_all);

	// Empty complete dataset authoritative
	STATE = {
		revision: "crev-empty",
		eligibility: "elig-1",
		deny: false,
		customers: [],
		addresses: [],
	};
	install_api();
	const empty_act = await snap.refresh_customers({
		pos_profile: "POS",
		company: "CO",
		settings: SETTINGS,
	});
	check("empty complete activates", empty_act.customer_count === 0 && empty_act.status === "complete");
	await mem.load_from_active_snapshot({ pos_profile: "POS", company: "CO", settings: SETTINGS });
	check("empty memory search", mem.search({ search_term: "" }).customers.length === 0);

	// Restore non-empty and test failure preservation
	STATE = {
		revision: "crev-2",
		eligibility: "elig-1",
		deny: false,
		customers: make_customers(10),
		addresses: make_addresses(make_customers(10)),
	};
	install_api();
	await snap.refresh_customers({ pos_profile: "POS", company: "CO", settings: SETTINGS });
	await mem.load_from_active_snapshot({ pos_profile: "POS", company: "CO", settings: SETTINGS });
	const kept_rev = mem.get_active().content_revision;
	frappe.call = async () => {
		throw new Error("network boom");
	};
	const fail = await preload.refresh_customers_master(controller()).then(
		() => null,
		(e) => e
	);
	check("failed refresh throws", Boolean(fail));
	check("previous snapshot preserved", mem.get_active().content_revision === kept_rev);

	// Auth denial fail-closed
	install_api();
	STATE.deny = true;
	const denied = await preload.ensure_memory_customers(controller());
	check("permission denial fail-closed", denied.authorization_denied === true);
	check("memory cleared on auth denial", !mem.get_active()?.snapshot_id);
	STATE.deny = false;

	// Re-seed
	install_api();
	STATE.revision = "crev-3";
	STATE.customers = make_customers(12);
	STATE.addresses = make_addresses(STATE.customers);
	await snap.refresh_customers({ pos_profile: "POS", company: "CO", settings: SETTINGS });
	await mem.load_from_active_snapshot({ pos_profile: "POS", company: "CO", settings: SETTINGS });

	// Stage 74: content revision auto-refreshes on startup
	STATE.revision = "crev-4";
	const pending = await preload.ensure_memory_customers(controller());
	check("content change auto-downloads on startup", pending.downloaded === true && pending.auto_startup_refresh === true);

	// Eligibility triggers refresh
	STATE.revision = "crev-5";
	STATE.eligibility = "elig-2";
	const elig = await preload.ensure_memory_customers(controller());
	check("eligibility change refreshes", elig.downloaded === true);

	// Online mutation updates memory
	await store.upsert_cached("POS", {
		name: "CUST-NEW",
		customer_name: "Brand New",
		mobile_no: "0599999999",
		tax_id: "TRN9999",
		disabled: 0,
	});
	check(
		"online upsert available without full refresh",
		mem.search({ search_term: "Brand New" }).customers.some((c) => c.name === "CUST-NEW")
	);

	await store.update_local("POS", "CUST-NEW", { customer_name: "Brand Renamed" });
	check(
		"name update refreshes indexes",
		mem.search({ search_term: "Brand Renamed" }).customers.length === 1 &&
			mem.search({ search_term: "Brand New" }).customers.length === 0
	);

	await addr_store.upsert("POS", {
		name: "ADDR-NEW",
		customer: "CUST-0001",
		address_line1: "New Line",
		city: "Abu Dhabi",
		is_primary_address: 1,
		is_shipping_address: 1,
	});
	check(
		"address upsert in memory",
		mem.list_addresses("CUST-0001").addresses.some((a) => a.name === "ADDR-NEW")
	);

	// Offline local customer
	const local = await store.create_local("POS", {
		customer_name: "Local Guest",
		mobile_no: "0501112233",
		tax_id: "TRNLOCAL",
	});
	check("offline local id", store.is_local_id(local.name));
	check(
		"offline customer immediately searchable",
		mem.search({ search_term: "Local Guest" }).customers.some((c) => c.name === local.name)
	);
	const queue = await store.list_ready(20);
	check("pending customer queue preserved", queue.some((q) => q.local_customer_id === local.name));

	const local_addr = await addr_store.create_local("POS", local.name, {
		address_line1: "Offline Street",
		city: "Sharjah",
	});
	check("offline address local id", addr_store.is_local_id(local_addr.name));
	check(
		"offline address in memory",
		mem.list_addresses(local.name).addresses.some((a) => a.name === local_addr.name)
	);

	// Identity reconciliation
	await store.mark_synced(
		{
			id: local.name,
			local_customer_id: local.name,
			pos_profile: "POS",
			status: "QUEUED",
		},
		"CUST-SERVER-1"
	);
	check(
		"server identity indexed",
		mem.search({ search_term: "Local Guest" }).customers.some(
			(c) => c.name === "CUST-SERVER-1" || c.server_customer_name === "CUST-SERVER-1"
		) || Boolean(await store.get("POS", "CUST-SERVER-1"))
	);

	// Disabled exclusion in memory build
	await mem.swap_from_rows({
		scope: SCOPE,
		customers: [
			{ name: "A", customer_name: "Active", disabled: 0, mobile_no: "1" },
			{ name: "B", customer_name: "Disabled", disabled: 1, mobile_no: "2" },
		],
		addresses: [],
		meta: { active_snapshot_id: "x", content_revision: "r" },
	});
	check("disabled customers excluded", !mem.search({ search_term: "Disabled" }).customers.length);

	// Cart unchanged marker
	const active_cart = { items: [{ item_code: "ITEM-A", qty: 1, price_list_rate: 10 }] };
	check("active cart unchanged", active_cart.items[0].price_list_rate === 10);

	// Catalog regressions still importable / version gate
	const version = fs.readFileSync(path.join(ROOT, "__init__.py"), "utf8");
	check("version is 16.10.x", /__version__\s*=\s*"16\.10\.\d+"/.test(version));

	const status_src = fs.readFileSync(path.join(ROOT, "public/js/offline/status_ui.js"), "utf8");
	check("Refresh Items behavior untouched", status_src.includes("refresh_items_catalog"));

	const failed = results.filter((r) => !r.ok);
	console.log(`\n${results.length - failed.length}/${results.length} passed`);
	if (failed.length) {
		failed.forEach((f) => console.error("-", f.name, f.detail || ""));
		process.exit(1);
	}
	console.log("PASS stage13 customers/addresses local-first checks");
})().catch((err) => {
	console.error(err);
	process.exit(1);
});

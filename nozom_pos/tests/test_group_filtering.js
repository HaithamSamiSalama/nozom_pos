/**
 * Stage 03 — POS item group filtering / stale-request regression checks.
 * Run: node nozom_pos/tests/test_group_filtering.js
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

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
global.flt = (value, precision) => {
	const number = Number(value);
	if (!Number.isFinite(number)) return 0;
	if (precision == null) return number;
	const factor = 10 ** precision;
	return Math.round(number * factor) / factor;
};
global.__ = (value) => value;
global.frappe = {
	provide(ns) {
		const parts = String(ns).split(".");
		let cursor = global;
		for (const part of parts) {
			cursor[part] = cursor[part] || {};
			cursor = cursor[part];
		}
	},
	session: { user: "tester" },
	utils: { escape_html: (v) => String(v || "") },
	show_alert() {},
};

const memory = {
	items: [],
	item_groups: [],
	meta: [],
	config: [],
};

global.nozom_pos = { offline: {} };
frappe.provide("nozom_pos.offline");

nozom_pos.offline.db = {
	async get_all(store) {
		return [...(memory[store] || [])];
	},
	async get(store, id) {
		return (memory[store] || []).find((row) => row.id === id) || null;
	},
	async put(store, row) {
		memory[store] = memory[store] || [];
		const idx = memory[store].findIndex((r) => r.id === row.id);
		if (idx >= 0) memory[store][idx] = row;
		else memory[store].push(row);
	},
	async put_many(store, rows) {
		for (const row of rows) await this.put(store, row);
	},
	async count() {
		return 0;
	},
};

const catalogPath = path.join(ROOT, "public/js/offline/catalog_cache.js");
vm.runInThisContext(fs.readFileSync(catalogPath, "utf8"), { filename: catalogPath });

const catalog = nozom_pos.offline.catalog;

// --- catalog helpers ---
check(
	"all items group is unrestricted",
	catalog.is_unrestricted_item_group("") &&
		catalog.is_unrestricted_item_group("All Items") &&
		catalog.is_unrestricted_item_group("All Item Groups")
);

check(
	"specific group is restricted",
	catalog.is_unrestricted_item_group("Beverages") === false
);

const nested_groups = [
	{ name: "Food", parent_item_group: "All Item Groups" },
	{ name: "Snacks", parent_item_group: "Food" },
	{ name: "Drinks", parent_item_group: "All Item Groups" },
];
const expanded = catalog.expand_group_names(nested_groups, "Food");
check(
	"root/nested expand includes descendants",
	expanded.has("Food") && expanded.has("Snacks") && !expanded.has("Drinks")
);

const legacy_rows = [
	{ item_code: "A1", item_group: "", item_name: "A1" },
	{ item_code: "B1", item_group: "Beverages", item_name: "B1" },
	{ item_code: "C1", item_group: "Snacks", item_name: "C1" },
];

const missing_meta = catalog.filter_rows_by_item_group(legacy_rows, "Beverages", nested_groups);
check(
	"missing group metadata never unfilters specific group",
	missing_meta.length === 1 && missing_meta[0].item_code === "B1",
	missing_meta.map((r) => r.item_code).join(",")
);

const all_items = catalog.filter_rows_by_item_group(legacy_rows, "", nested_groups);
check("empty group keeps all rows including legacy", all_items.length === 3);

const nested = catalog.filter_rows_by_item_group(
	[
		{ item_code: "F1", item_group: "Food" },
		{ item_code: "S1", item_group: "Snacks" },
		{ item_code: "D1", item_group: "Drinks" },
	],
	"Food",
	nested_groups
);
check(
	"parent group includes nested descendants",
	nested.map((r) => r.item_code).sort().join(",") === "F1,S1"
);

(async () => {
	memory.items = [
		{
			id: "P::PL::LEGACY::Nos",
			pos_profile: "P",
			price_list: "PL",
			site: "",
			user: "tester",
			company: "",
			warehouse: "",
			item_code: "LEGACY",
			item_name: "Legacy",
			item_group: "",
			uom: "Nos",
		},
		{
			id: "P::PL::TEA::Nos",
			pos_profile: "P",
			price_list: "PL",
			site: "",
			user: "tester",
			company: "",
			warehouse: "",
			item_code: "TEA",
			item_name: "Tea",
			item_group: "Beverages",
			uom: "Nos",
			barcode: "123456",
		},
		{
			id: "P::PL::CHIPS::Nos",
			pos_profile: "P",
			price_list: "PL",
			site: "",
			user: "tester",
			company: "",
			warehouse: "",
			item_code: "CHIPS",
			item_name: "Chips",
			item_group: "Snacks",
			uom: "Nos",
		},
	];
	memory.item_groups = [
		{
			id: "P::Beverages",
			pos_profile: "P",
			site: "",
			user: "tester",
			company: "",
			warehouse: "",
			price_list: "PL",
			name: "Beverages",
			parent_item_group: "All Item Groups",
		},
		{
			id: "P::Snacks",
			pos_profile: "P",
			site: "",
			user: "tester",
			company: "",
			warehouse: "",
			price_list: "PL",
			name: "Snacks",
			parent_item_group: "Food",
		},
		{
			id: "P::Food",
			pos_profile: "P",
			site: "",
			user: "tester",
			company: "",
			warehouse: "",
			price_list: "PL",
			name: "Food",
			parent_item_group: "All Item Groups",
		},
	];

	const offline_beverages = await catalog.search_items({
		pos_profile: "P",
		price_list: "PL",
		item_group: "Beverages",
		search_term: "",
	});
	check(
		"offline filtering excludes legacy incomplete rows",
		offline_beverages.length === 1 && offline_beverages[0].item_code === "TEA"
	);

	const offline_all = await catalog.search_items({
		pos_profile: "P",
		price_list: "PL",
		item_group: "",
		search_term: "",
	});
	check("offline all items returns full profile cache", offline_all.length === 3);

	const offline_food = await catalog.search_items({
		pos_profile: "P",
		price_list: "PL",
		item_group: "Food",
		search_term: "",
	});
	check(
		"offline nested parent includes snacks",
		offline_food.map((r) => r.item_code).sort().join(",") === "CHIPS"
	);

	const same_search_a = await catalog.search_items({
		pos_profile: "P",
		price_list: "PL",
		item_group: "Beverages",
		search_term: "t",
	});
	const same_search_b = await catalog.search_items({
		pos_profile: "P",
		price_list: "PL",
		item_group: "Snacks",
		search_term: "t",
	});
	check(
		"same search across groups stays scoped",
		same_search_a.length === 1 &&
			same_search_a[0].item_code === "TEA" &&
			same_search_b.length === 0
	);

	const empty = await catalog.search_items({
		pos_profile: "P",
		price_list: "PL",
		item_group: "Missing Group",
		search_term: "",
	});
	check("empty results stay empty for unknown group", empty.length === 0);

	// --- selector helpers ---
	global.erpnext = { PointOfSale: {} };
	const selectorPath = path.join(ROOT, "public/js/pos_item_selector.js");
	const selectorSrc = fs.readFileSync(selectorPath, "utf8");
	// Strip ES module import; helpers + class are what we need.
	const transformed =
		selectorSrc.replace(/import\s+onScan\s+from\s+"onscan\.js";\s*/m, "const onScan = { attachTo() {}, decodeKeyEvent() {} };\n") +
		"\nthis.erpnext = erpnext;\n";

	const sandbox = {
		erpnext: { PointOfSale: {} },
		frappe,
		nozom_pos,
		cint,
		flt,
		__,
		console,
		window: {},
		cur_pos: null,
		cur_page: { page: { page: {} } },
		escape: (v) => v,
		unescape: (v) => v,
		format_currency: (v) => String(v ?? ""),
		$: () => ({
			append() {
				return this;
			},
			find() {
				return this;
			},
			on() {
				return this;
			},
			addClass() {
				return this;
			},
			removeClass() {
				return this;
			},
			html() {
				return this;
			},
			css() {
				return this;
			},
			attr() {
				return this;
			},
			toggle() {
				return this;
			},
			val() {
				return this;
			},
			trigger() {
				return this;
			},
			length: 1,
			[0]: { value: "" },
		}),
		document: {},
		setTimeout,
		clearTimeout,
	};
	sandbox.window = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(transformed, sandbox, { filename: selectorPath });

	const helpers = sandbox.erpnext.PointOfSale.item_selector_helpers;
	check("helpers exported", Boolean(helpers?.item_list_signature && helpers.search_memo_key));

	const sig1 = helpers.item_list_signature([
		{
			item_code: "TEA",
			item_name: "Tea",
			price_list_rate: 10,
			uom: "Nos",
			currency: "AED",
			actual_qty: 5,
			barcode: "123",
			batch_no: "",
			serial_no: "",
		},
	]);
	const sig2 = helpers.item_list_signature([
		{
			item_code: "TEA",
			item_name: "Tea Premium",
			price_list_rate: 12,
			uom: "Nos",
			currency: "AED",
			actual_qty: 5,
			barcode: "123",
			batch_no: "",
			serial_no: "",
		},
	]);
	check("signature changes when name/price change with same code", sig1 !== sig2);

	const key_a = helpers.search_memo_key({
		pos_profile: "P",
		price_list: "PL",
		item_group: "Beverages",
		search_term: "tea",
	});
	const key_b = helpers.search_memo_key({
		pos_profile: "P",
		price_list: "PL",
		item_group: "Snacks",
		search_term: "tea",
	});
	check("search memo keys include item group", key_a !== key_b);

	check(
		"normalize empty server array",
		helpers.normalize_items_message([]).items.length === 0
	);
	check(
		"normalize missing items",
		helpers.normalize_items_message(undefined).items.length === 0
	);
	check(
		"normalize object without items",
		helpers.normalize_items_message({}).items.length === 0
	);

	// Rapid group switch with reversed response order.
	const renders = [];
	const auto_adds = [];
	const loading_stops = [];
	let token = 0;

	const fake = {
		_items_request_token: 0,
		search_index: {},
		items: [],
		auto_add_item: true,
		item_group: "",
		pos_profile: "P",
		price_list: "PL",
		search_field: { $input: [{ value: "123456" }] },
		$items_container: { length: 1 },
		next_items_request_token() {
			this._items_request_token += 1;
			return this._items_request_token;
		},
		is_current_items_request(t) {
			return helpers.is_current_request(t, this._items_request_token);
		},
		normalize_items_message: helpers.normalize_items_message,
		invalidate_search_memo() {
			this.search_index = {};
		},
		render_item_list(items) {
			renders.push({
				token: this._items_request_token,
				codes: (items || []).map((i) => i.item_code),
			});
			this.items = items || [];
		},
		add_filtered_item_to_cart() {
			auto_adds.push(this._items_request_token);
			this.search_field.$input[0].value = "";
		},
		stop_item_loading_animation() {
			loading_stops.push(this._items_request_token);
		},
		start_item_loading_animation() {},
	};

	function apply_result(selector, request_token, message, { allow_auto_add = true } = {}) {
		if (!selector.is_current_items_request(request_token)) return false;
		const normalized = selector.normalize_items_message(message);
		selector.items = normalized.items;
		selector.render_item_list(normalized.items);
		if (
			allow_auto_add &&
			selector.auto_add_item &&
			selector.search_field.$input[0].value &&
			selector.items.length === 1
		) {
			selector.add_filtered_item_to_cart();
		}
		selector.stop_item_loading_animation();
		return true;
	}

	const t1 = fake.next_items_request_token();
	fake.item_group = "Beverages";
	const t2 = fake.next_items_request_token();
	fake.item_group = "Snacks";

	// Reversed order: snacks response first (current), beverages later (stale).
	apply_result(fake, t2, { items: [{ item_code: "CHIPS", item_group: "Snacks" }] }, {
		allow_auto_add: false,
	});
	const stale_applied = apply_result(
		fake,
		t1,
		{ items: [{ item_code: "TEA", item_group: "Beverages" }] },
		{ allow_auto_add: false }
	);

	check("stale reversed response is ignored", stale_applied === false);
	check(
		"latest group result remains rendered",
		renders.length === 1 && renders[0].codes.join(",") === "CHIPS"
	);
	check("stale response does not stop newer loading ownership", loading_stops.join(",") === "2");

	// Barcode auto-add exactly once with generation protection.
	renders.length = 0;
	auto_adds.length = 0;
	loading_stops.length = 0;
	fake.search_field.$input[0].value = "123456";
	fake.item_group = "Beverages";
	const barcode_token = fake.next_items_request_token();
	apply_result(fake, barcode_token, {
		items: [{ item_code: "TEA", barcode: "123456", item_group: "Beverages" }],
	});
	// Late duplicate of same logical scan must not auto-add again after clear.
	fake.search_field.$input[0].value = "";
	const late = apply_result(fake, barcode_token, {
		items: [{ item_code: "TEA", barcode: "123456", item_group: "Beverages" }],
	});
	check("barcode auto-add happens", auto_adds.length === 1);
	check("cleared search does not auto-add again", late === true && auto_adds.length === 1);

	// Group change preserves search text but skips auto-add.
	auto_adds.length = 0;
	fake.search_field.$input[0].value = "123456";
	const group_token = fake.next_items_request_token();
	apply_result(
		fake,
		group_token,
		{ items: [{ item_code: "TEA", barcode: "123456", item_group: "Beverages" }] },
		{ allow_auto_add: false }
	);
	check(
		"group change with search does not auto-add",
		auto_adds.length === 0 && fake.search_field.$input[0].value === "123456"
	);

	// Source / Python contract checks
	const py = fs.readFileSync(path.join(ROOT, "overrides/point_of_sale.py"), "utf8");
	check(
		"get_items SQL selects item.item_group",
		/SELECT[\s\S]*item\.item_group[\s\S]*FROM\s+`tabItem` item/m.test(py)
	);
	check(
		"empty items_data returns normalized items payload",
		/if not items_data:\s*\n\s*return \{"items": \[\]\}/.test(py)
	);

	check(
		"selector source has request generation guards",
		/_items_request_token/.test(selectorSrc) &&
			/allow_auto_add:\s*false/.test(selectorSrc) &&
			/search_memo_key/.test(selectorSrc)
	);

	check(
		"unsafe price_list-only search memo removed",
		!/search_index\[selling_price_list\]\[search_term\]/.test(selectorSrc)
	);

	const version = fs.readFileSync(path.join(ROOT, "__init__.py"), "utf8");
	check(
		"version file present",
		/__version__\s*=\s*"16\.10\.(?:[5-9]|\d{2,})"/.test(version)
	);

	const failed = results.filter((r) => !r.ok);
	console.log(`\n${results.length - failed.length}/${results.length} passed`);
	if (failed.length) {
		failed.forEach((f) => console.error("-", f.name, f.detail || ""));
		process.exit(1);
	}
	console.log("PASS group filtering stage 03 checks");
})().catch((err) => {
	console.error(err);
	process.exit(1);
});

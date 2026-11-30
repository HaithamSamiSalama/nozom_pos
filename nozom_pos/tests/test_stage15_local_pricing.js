/**
 * Stage 15 — local item details & pricing behavioral tests.
 * Run: node nozom_pos/tests/test_stage15_local_pricing.js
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

function load_script(rel, sandbox) {
	const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
	vm.runInNewContext(src, sandbox, { filename: rel });
}

function make_sandbox() {
	const frappe = {
		provide(ns) {
			const parts = String(ns).split(".");
			let cur = globalThis;
			for (const p of parts) {
				cur[p] = cur[p] || {};
				cur = cur[p];
			}
			return cur;
		},
		session: { user: "cashier@example.com" },
		boot: { sitename: "nozom.local" },
		utils: { get_random: () => "rand" },
	};
	const sandbox = {
		frappe,
		window: { frappe, cur_pos: null, location: { hostname: "nozom.local" } },
		globalThis: null,
		cint: (v) => (v === true || v === 1 || v === "1" ? 1 : parseInt(v, 10) || 0),
		flt: (v) => {
			const n = parseFloat(v);
			return Number.isFinite(n) ? n : 0;
		},
		cstr: (v) => (v == null ? "" : String(v)),
		__: (s) => s,
		console,
	};
	sandbox.globalThis = sandbox;
	sandbox.window = sandbox;
	frappe.provide = (ns) => {
		const parts = String(ns).split(".");
		let cur = sandbox;
		for (const p of parts) {
			cur[p] = cur[p] || {};
			cur = cur[p];
		}
		return cur;
	};
	return sandbox;
}

const sandbox = make_sandbox();
load_script("public/js/offline/memory_catalog.js", sandbox);
load_script("public/js/offline/local_pricing.js", sandbox);

const mem = sandbox.nozom_pos.offline.memory_catalog;
const local = sandbox.nozom_pos.offline.local_pricing;
// Stage 17 requires exact catalog scope — stub snapshot helper for unit tests.
sandbox.nozom_pos.offline.catalog_snapshot = {
	scope_key: (parts) =>
		["v1", parts.site, parts.user, parts.company, parts.pos_profile, parts.warehouse, parts.price_list].join(
			"!"
		),
};
sandbox.frappe.boot = { sitename: "nozom.local" };
sandbox.frappe.session = { user: "cashier@example.com" };
sandbox.window.cur_pos = {
	pos_profile: "POS-1",
	company: "CO",
	settings: {
		company: "CO",
		warehouse: "WH",
		selling_price_list: "Standard Selling",
		ignore_pricing_rule: 1,
		name: "POS-1",
		currency: "AED",
	},
};

const ITEM = {
	item_code: "ITEM-A",
	item_name: "Item A",
	description: "Desc A",
	stock_uom: "Nos",
	sales_uom: "Box",
	uom: "Box",
	conversion_factor: 10,
	conversion_missing: false,
	price_list_rate: 25,
	price_missing: false,
	currency: "AED",
	uoms: [
		{ uom: "Nos", conversion_factor: 1 },
		{ uom: "Box", conversion_factor: 10 },
	],
	item_prices: [
		{ uom: "Nos", price_list_rate: 2.5, currency: "AED", batch_no: "" },
		{ uom: "Box", price_list_rate: 25, currency: "AED", batch_no: "" },
	],
	item_taxes: [{ item_tax_template: "VAT 5%", tax_category: "" }],
	barcodes: [{ barcode: "000123", uom: "Box" }],
	barcode: "000123",
	ambiguous_barcodes: [],
	has_serial_no: 0,
	has_batch_no: 0,
	is_stock_item: 1,
	item_group: "Products",
	actual_qty: 100,
};

const TEST_SCOPE = sandbox.nozom_pos.offline.catalog_snapshot.scope_key({
	site: "nozom.local",
	user: "cashier@example.com",
	company: "CO",
	pos_profile: "POS-1",
	warehouse: "WH",
	price_list: "Standard Selling",
});
mem.swap_from_rows({
	scope: TEST_SCOPE,
	items: [ITEM],
	groups: [{ name: "Products", parent_item_group: "", is_group: 0, lft: 1, rgt: 2 }],
	meta: { active_snapshot_id: "snap1" },
});

console.log("\n===== Stage 15 local pricing =====");

local.reset_counters();
const frm = {
	doc: {
		ignore_pricing_rule: 1,
		selling_price_list: "Standard Selling",
		customer: "CUST-1",
		company: "CO",
		currency: "AED",
		conversion_rate: 1,
		set_warehouse: "WH",
		items: [],
	},
};
const settings = {
	ignore_pricing_rule: 1,
	selling_price_list: "Standard Selling",
	company: "CO",
	warehouse: "WH",
	currency: "AED",
	name: "POS-1",
};

const add = local.evaluate({ item: { item_code: "ITEM-A", uom: "Box" }, frm, settings });
check("standard local item add eligible", add.ok === true && add.rate === 25);
const row = { item_code: "ITEM-A", qty: 1, uom: "Box" };
local.apply_local_new_item(row, add, { warehouse: "Stores" });
check("local add sets rate/conversion", row.rate === 25 && row.conversion_factor === 10);
check(
	"local add does not auto-apply tax template",
	row.item_tax_template == null || row.item_tax_template === undefined
);
check("decision still carries static tax rows", (add.item_taxes || []).length === 1);
check("zero static item-detail RPCs on local add", local.get_counters().static_item_detail_rpcs === 0);

const qty = local.evaluate({
	item: { item_code: "ITEM-A", uom: "Box" },
	frm,
	settings,
	field: "qty",
});
check("qty change eligible", qty.ok);
local.apply_local_qty(row, 3);
check("qty change local amount", row.qty === 3 && row.amount === 75);
check("repeated qty: no master RPC counter bump", local.get_counters().server_fallbacks === 0);

const uom_alt = local.evaluate({
	item: { item_code: "ITEM-A", uom: "Nos" },
	frm,
	settings,
	field: "uom",
});
check("alternate UOM pricing", uom_alt.ok && uom_alt.rate === 2.5 && uom_alt.conversion_factor === 1);
local.apply_local_uom(row, uom_alt);
check("UOM change updates rate", row.uom === "Nos" && row.rate === 2.5);

const bc = mem.lookup_barcode("000123");
check("barcode preserves leading zeros key", bc.status === "exact" && bc.barcode === "000123");
check("barcode UOM mapping", bc.item?.uom === "Box" && bc.item?.price_list_rate === 25);

// Missing price
mem.swap_from_rows({
	scope: TEST_SCOPE,
	items: [
		{
			...ITEM,
			item_code: "ITEM-MISS",
			price_list_rate: null,
			price_missing: true,
			item_prices: [],
			barcodes: [],
			barcode: "",
		},
	],
	groups: [{ name: "Products", parent_item_group: "", is_group: 0, lft: 1, rgt: 2 }],
	meta: { active_snapshot_id: "snap1" },
});
const miss = local.evaluate({ item: { item_code: "ITEM-MISS", uom: "Box" }, frm, settings });
check("missing price rejected", miss.reject === true && miss.reason === "price_missing");

// Explicit zero
mem.swap_from_rows({
	scope: TEST_SCOPE,
	items: [
		{
			...ITEM,
			item_code: "ITEM-ZERO",
			price_list_rate: 0,
			price_missing: false,
			item_prices: [{ uom: "Box", price_list_rate: 0, currency: "AED", batch_no: "" }],
			barcodes: [],
			barcode: "",
		},
	],
	groups: [{ name: "Products", parent_item_group: "", is_group: 0, lft: 1, rgt: 2 }],
	meta: { active_snapshot_id: "snap1" },
});
const zero = local.evaluate({ item: { item_code: "ITEM-ZERO", uom: "Box" }, frm, settings });
check("explicit zero price allowed", zero.ok === true && zero.rate === 0);

// Invalid conversion
mem.swap_from_rows({
	scope: TEST_SCOPE,
	items: [
		{
			...ITEM,
			item_code: "ITEM-CONV",
			uom: "Carton",
			conversion_factor: null,
			conversion_missing: true,
			uoms: [{ uom: "Nos", conversion_factor: 1 }],
			item_prices: [{ uom: "Carton", price_list_rate: 9, currency: "AED", batch_no: "" }],
			barcodes: [],
			barcode: "",
		},
	],
	groups: [{ name: "Products", parent_item_group: "", is_group: 0, lft: 1, rgt: 2 }],
	meta: { active_snapshot_id: "snap1" },
});
const bad_conv = local.evaluate({ item: { item_code: "ITEM-CONV", uom: "Carton" }, frm, settings });
check("missing conversion rejected", bad_conv.reject === true && bad_conv.reason === "conversion_missing");

// Dynamic pricing fallback
mem.swap_from_rows({
	scope: TEST_SCOPE,
	items: [ITEM],
	groups: [{ name: "Products", parent_item_group: "", is_group: 0, lft: 1, rgt: 2 }],
	meta: { active_snapshot_id: "snap1" },
});
const dyn = local.evaluate({
	item: { item_code: "ITEM-A", uom: "Box" },
	frm: { doc: { ignore_pricing_rule: 0, selling_price_list: "Standard Selling", customer: "C1" } },
	settings: { ignore_pricing_rule: 0 },
});
check("dynamic pricing server fallback", dyn.needs_server === true && dyn.reason === "dynamic_pricing");

// Customer-specific price list
sandbox.nozom_pos.offline.memory_customers = {
	get: (name) => (name === "VIP" ? { default_price_list: "VIP Selling" } : null),
};
const cust = local.evaluate({
	item: { item_code: "ITEM-A", uom: "Box" },
	frm: {
		doc: {
			ignore_pricing_rule: 1,
			selling_price_list: "Standard Selling",
			customer: "VIP",
		},
	},
	settings,
});
check("customer-specific pricing falls back", cust.needs_server === true);

// Batch-specific prices
mem.swap_from_rows({
	scope: TEST_SCOPE,
	items: [
		{
			...ITEM,
			item_prices: [
				{ uom: "Box", price_list_rate: 25, currency: "AED", batch_no: "BATCH-1" },
			],
		},
	],
	groups: [{ name: "Products", parent_item_group: "", is_group: 0, lft: 1, rgt: 2 }],
	meta: { active_snapshot_id: "snap1" },
});
const batch = local.evaluate({
	item: { item_code: "ITEM-A", uom: "Box" },
	frm,
	settings,
});
check("batch-specific price server fallback", batch.needs_server === true);

// Source contracts
const catalog_py = fs.readFileSync(path.join(ROOT, "api/catalog.py"), "utf8");
check("catalog exposes price_missing", catalog_py.includes("price_missing"));
check("catalog batches item taxes", catalog_py.includes("_batch_item_taxes"));
const controller = fs.readFileSync(path.join(ROOT, "public/js/pos_controller.js"), "utf8");
check("controller uses local_pricing", controller.includes("local_pricing"));
check("controller allows explicit zero", controller.includes("rate === undefined || rate === null"));
check("does not reject rate == 0 as missing", !/rate == undefined \|\| rate == 0/.test(controller));
const bundle = fs.readFileSync(path.join(ROOT, "public/js/nozom_pos.bundle.js"), "utf8");
check("local_pricing wired in bundle", bundle.includes("local_pricing.js"));

const version = fs.readFileSync(path.join(ROOT, "__init__.py"), "utf8");
check("version is 16.10.x", /__version__\s*=\s*"16\.10\.\d+"/.test(version));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
console.log("PASS stage15 local item details/pricing checks");

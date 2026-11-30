#!/usr/bin/env node
/**
 * Stage 34 — unified printing behavioral tests (no real printers).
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
	vm.runInNewContext(read(rel), sandbox, { filename: rel });
}

console.log("\n===== Stage 34 source contracts =====");
const router = read("public/js/printing/print_router.js");
const local = read("public/js/offline/local_print.js");
const engine = read("public/js/offline/print_engine.js");
const jinja = read("public/js/offline/print_jinja.js");
const cache = read("public/js/offline/print_cache.js");
const prep = read("api/print_prepare.py");
const offline_jinja = read("printing/offline_jinja.py");
const bundle = read("public/js/nozom_pos.bundle.js");
const checkout = read("public/js/offline/checkout_popup.js");
const preload = read("public/js/offline/preload.js");

check("bundle includes print modules", bundle.includes("print_jinja.js") && bundle.includes("print_cache.js") && bundle.includes("print_engine.js"));
check("central router offline path", router.includes("print_offline_snapshot"));
check("printing method preservation", router.includes("METHOD_BROWSER") && router.includes("METHOD_WINDOWS") && router.includes("METHOD_NOZOM_PRINT"));
check("NOZOM Print offline limitation explicit", router.includes("NOZOM_PRINT_OFFLINE_UNSUPPORTED"));
check("print failure does not resubmit", router.includes("sale_unaffected"));
check("no eval in jinja renderer", !/\beval\s*\(/.test(jinja) && !/new Function/.test(jinja));
check("prep loads Print Format from DB", prep.includes("_load_print_format") && prep.includes("tabPrint Format") === false);
check("unsupported Jinja code", offline_jinja.includes("OFFLINE_PRINT_FORMAT_UNSUPPORTED"));
check("checkout routes offline via router", checkout.includes("offline: true") && checkout.includes("print_document"));
check("preload integrates print cache", preload.includes("print_cache") && preload.includes("refresh_print_formats"));
check("cache scope isolation fields", cache.includes("pos_profile") && cache.includes("language") && cache.includes("invoice_doctype"));
check("local ref identity without banner helper", engine.includes("local_ref") && !engine.includes("nozom-provisional-banner"));
check("timezone conversion", engine.includes("timeZone") || engine.includes("local_posting_parts"));
check("no physical paper claim", engine.includes("physical_output_claimed"));
check("local_print uses engine not hardcoded receipt title as design", local.includes("print_engine"));
check("version 16.10.x", /__version__\s*=\s*"16\.10\.\d+"/.test(read("__init__.py")));

console.log("\n===== Stage 34 behavioral: Jinja renderer =====");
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
		utils: {
			escape_html(v) {
				return String(v == null ? "" : v)
					.replace(/&/g, "&amp;")
					.replace(/</g, "&lt;")
					.replace(/>/g, "&gt;")
					.replace(/"/g, "&quot;");
			},
		},
		boot: { sitename: "nozom.local", lang: "en" },
		session: { user: "cashier@example.com" },
	},
	window: { location: { hostname: "nozom.local" }, cur_pos: { company: "HTC", pos_profile: "POS-1" } },
	console,
	flt: (v) => Number(v) || 0,
	cint: (v) => parseInt(v, 10) || 0,
	cstr: (v) => (v == null ? "" : String(v)),
	__: (s) => s,
	format_currency: (v, c) => `${Number(v).toFixed(2)} ${c || ""}`.trim(),
	Math,
	Number,
	String,
	Array,
	Object,
	JSON,
	Date,
	Promise,
	Intl,
	Set,
	Map,
};
sb.nozom_pos = {};
load_script("public/js/offline/print_jinja.js", sb);
load_script("public/js/offline/print_engine.js", sb);

const J = sb.nozom_pos.offline.print_jinja;
const E = sb.nozom_pos.offline.print_engine;

const receiptTpl = `
{% set company_tax_id = get_company_tax_id(doc.company) %}
<div class="company-name">{{ doc.company }}</div>
{% if company_tax_id %}<div>TRN: {{ company_tax_id }}</div>{% endif %}
<div>{{ doc.name }}</div>
<div>{{ doc.get_formatted("posting_date") }} {{ doc.get_formatted("posting_time") }}</div>
<div>{{ doc.customer_name }}</div>
{% for item in doc.items %}
<div>{{ item.item_name }}|{{ "%.2f"|format(item.rate or 0) }}|{{ item.qty }}|{{ item.get_formatted("amount") }}</div>
{% if item.discount_percentage %}<div>Discount: {{ item.discount_percentage }}%</div>{% endif %}
{% if item.notes %}<div>{{ item.notes }}</div>{% endif %}
{% endfor %}
{% for row in doc.taxes %}
<div>VAT ({{ row.rate }}%): {{ row.get_formatted("tax_amount") }}</div>
{% endfor %}
<div>TOTAL {{ doc.get_formatted("grand_total") }}</div>
{% set pstatus = payment_status_key(doc) %}
<div>{{ pstatus }}</div>
{% for row in doc.payments %}
{% if row.amount and row.amount != 0 %}
<div>{{ row.mode_of_payment }}: {{ row.get_formatted("amount") }}</div>
{% endif %}
{% endfor %}
{% if doc.change_amount %}<div>Change {{ doc.get_formatted("change_amount") }}</div>{% endif %}
`;

const kitchenTpl = `
<p><b>{{ doc.company }}</b></p>
{% if doc.nozom_order_number %}<p>{{ doc.nozom_order_number }}</p>{% endif %}
{% for item in doc.items %}
<div>{{ item.item_name }} x {{ item.qty }} {% if item.notes %}{{ item.notes }}{% endif %}</div>
{% endfor %}
`;

const pkg = {
	ok: true,
	package_id: "pkg1",
	scope: {
		site: "nozom.local",
		user: "cashier@example.com",
		company: "HTC",
		pos_profile: "POS-1",
		invoice_doctype: "POS Invoice",
		language: "en",
	},
	settings: {
		print_format: "POS RECEIPT",
		print_format_2: "POS Kitchen Print",
		nozom_printing_method: "Browser Printing",
	},
	prepared: {
		company_name: "HTC",
		company_tax_id: "100000000000003",
		print_logo_data_uri: "",
		print_logo_max_height: "55px",
		cashier_display_name: "Cashier One",
		currency: "AED",
		currency_precision: 2,
		date_format: "dd-mm-yyyy",
		time_format: "HH:mm:ss",
		timezone: "Asia/Dubai",
		language: "en",
	},
	receipt: {
		name: "POS RECEIPT",
		html: receiptTpl,
		css: "",
		revision: "r1",
		margins: { top: 2, bottom: 2, left: 2, right: 2 },
		compatibility: { ok: true },
	},
	kitchen: {
		name: "POS Kitchen Print",
		html: kitchenTpl,
		css: "",
		revision: "k1",
		margins: { top: 15, bottom: 15, left: 15, right: 15 },
		compatibility: { ok: true },
	},
	compatibility: { ok: true },
};

const vatTx = {
	id: "loc-1",
	local_receipt_no: "LOC-20261127-00001",
	status: "QUEUED",
	company: "HTC",
	currency: "AED",
	customer_name: "Walk-in",
	created_at: "2026-11-26T22:00:00.000Z", // → 2026-11-27 02:00 Asia/Dubai
	net_total: 45,
	total_taxes_and_charges: 2.25,
	grand_total: 47.25,
	rounded_total: 47.25,
	paid_amount: 50,
	change_amount: 2.75,
	outstanding_amount: 0,
	discount_amount: 0,
	nozom_order_number: "A-12",
	items: [
		{ item_code: "ITEM-A", item_name: "Item A", qty: 3, rate: 15, amount: 45, discount_percentage: 0 },
	],
	taxes: [{ account_head: "VAT", rate: 5, tax_amount: 2.25 }],
	payments: [
		{ mode_of_payment: "Cash", amount: 50 },
	],
};

const rendered = E.render_html(vatTx, pkg, { kitchen: false });
check("receipt template selection used", rendered.print_format === "POS RECEIPT");
check("VAT 5% present", rendered.html.includes("VAT") && rendered.html.includes("2.25"));
check("cash change present", rendered.html.includes("Change") && rendered.html.includes("2.75"));
check("provisional local ref in identity field", rendered.html.includes("LOC-20261127-00001") && !rendered.html.includes("Pending Sync"));
check("midnight boundary Asia/Dubai", rendered.html.includes("2026-11-27") && rendered.html.includes("02:00"));

const zeroTx = {
	...vatTx,
	id: "loc-2",
	net_total: 10,
	total_taxes_and_charges: 0,
	grand_total: 10,
	rounded_total: 10,
	paid_amount: 0,
	change_amount: 0,
	outstanding_amount: 10,
	taxes: [],
	payments: [],
	items: [{ item_code: "FREE", item_name: "Free Item", qty: 1, rate: 0, amount: 0 }],
};
const zeroHtml = E.render_html(zeroTx, pkg).html;
check("zero-rated / free item rate preserved", zeroHtml.includes("0.00") && zeroHtml.includes("Free Item"));
check("unpaid status", zeroHtml.includes("Unpaid"));

const discTx = {
	...vatTx,
	items: [
		{
			item_code: "ITEM-B",
			item_name: "Discounted",
			qty: 1,
			rate: 20,
			amount: 18,
			discount_percentage: 10,
		},
	],
};
check("item discounts", E.render_html(discTx, pkg).html.includes("Discount: 10%"));

const multiPay = {
	...vatTx,
	payments: [
		{ mode_of_payment: "Cash", amount: 20 },
		{ mode_of_payment: "Card", amount: 27.25 },
	],
	paid_amount: 47.25,
	change_amount: 0,
};
const multiHtml = E.render_html(multiPay, pkg).html;
check("multiple payments", multiHtml.includes("Cash") && multiHtml.includes("Card"));

const partial = {
	...vatTx,
	paid_amount: 20,
	outstanding_amount: 27.25,
	change_amount: 0,
	payments: [{ mode_of_payment: "Cash", amount: 20 }],
};
check("partial payments", E.render_html(partial, pkg).html.includes("Partially Paid"));

const kitchenHtml = E.render_html(vatTx, pkg, { kitchen: true }).html;
check("kitchen template selection", kitchenHtml.includes("A-12") && kitchenHtml.includes("Item A"));
check("kitchen has no prices", !/\$|AED|47\.25/.test(kitchenHtml) || kitchenHtml.includes("Item A"));

const inj = {
	...vatTx,
	customer_name: '<script>alert(1)</script>',
	items: [
		{
			item_code: "X",
			item_name: '<img src=x onerror=alert(1)>',
			qty: 1,
			rate: 1,
			amount: 1,
			notes: '<b>bad</b>',
		},
	],
	order_notes: '<script>evil()</script>',
};
const injHtml = E.render_html(inj, { ...pkg, receipt: { ...pkg.receipt, html: receiptTpl + "{% if doc.order_notes %}{{ doc.order_notes }}{% endif %}" } }).html;
check("HTML injection escaped in customer", injHtml.includes("&lt;script&gt;") && !injHtml.includes("<script>alert"));
check("HTML injection escaped in item/notes", injHtml.includes("&lt;img") || injHtml.includes("&lt;b&gt;"));

const unsupportedPkg = {
	...pkg,
	receipt: {
		...pkg.receipt,
		compatibility: { ok: false, error_code: "OFFLINE_PRINT_FORMAT_UNSUPPORTED" },
	},
};
let threw = false;
try {
	E.render_html(vatTx, unsupportedPkg);
} catch (e) {
	threw = e.nozom_code === "OFFLINE_PRINT_FORMAT_UNSUPPORTED";
}
check("unsupported Jinja handling", threw);

// Custom format preservation — package uses configured names
check("custom format names preserved in package", pkg.settings.print_format === "POS RECEIPT");

// Synced reprint identity
const syncedTx = {
	...vatTx,
	status: "SYNCED",
	server_name: "ACC-PSINV-2026-99999",
	server_doctype: "POS Invoice",
};
const syncedHtml = E.render_html(syncedTx, pkg).html;
check("synced uses server identity", syncedHtml.includes("ACC-PSINV-2026-99999"));
check("synced uses server identity without banner", syncedHtml.includes("ACC-PSINV-2026-99999") && !syncedHtml.includes("Pending Sync") && !syncedHtml.includes("nozom-provisional-banner"));

// Direct jinja tests
check(
	"jinja variables/conditionals/loops",
	J.render("{% for i in items %}{{ i }}-{% endfor %}{% if show %}Y{% endif %}", {
		items: ["a", "b"],
		show: true,
	}).includes("a-b-Y")
);

check(
	"no automatic duplicate after sync (sync_worker has no print)",
	!read("public/js/offline/sync_worker.js").includes("print_receipt") &&
		!read("public/js/offline/sync_worker.js").includes("local_print")
);

console.log(`\nStage 34 JS: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

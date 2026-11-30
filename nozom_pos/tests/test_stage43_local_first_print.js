#!/usr/bin/env node
/**
 * Stage 43 — local-first unified print formats (targeted; no printers; no network).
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

console.log("\n===== Stage 43 source contracts =====");
const jinja = read("public/js/offline/print_jinja.js");
const engine = read("public/js/offline/print_engine.js");
const cache = read("public/js/offline/print_cache.js");
const prep = read("api/print_prepare.py");
const router = read("public/js/printing/print_router.js");
const index = read("public/js/offline/index.js");
const status = read("public/js/offline/status_ui.js");
const preload = read("public/js/offline/preload.js");
const fixtures = JSON.parse(read("fixtures/print_format.json"));
const receiptFixture = fixtures.find((f) => f.name === "POS RECEIPT");
const kitchenFixture = fixtures.find((f) => f.name === "POS Kitchen Print");

check("no eval/Function in jinja", !/\beval\s*\(/.test(jinja) && !/new Function/.test(jinja));
check("quote-aware parser present", jinja.includes("split_top_level") && jinja.includes("balanced_call"));
check("prepare_print_packages bilingual", prep.includes("prepare_print_packages") && prep.includes("BILINGUAL_LANGS"));
check("printview style in package", prep.includes("_render_printview_style") || prep.includes("get_print_style"));
check("letterhead + assets embedded", prep.includes("_letterhead_bundle") && prep.includes("_embed_local_assets_in_html"));
check("remote imports stripped", prep.includes("_strip_remote_imports"));
check("package_revision covers assets", prep.includes("package_revision") && prep.includes("logo"));
check("invoice snapshot API (no template)", prep.includes("get_invoice_print_snapshot"));
check("local pipeline for Browser/Windows", router.includes("local_pipeline_print") && router.includes("canonical local"));
check("NOZOM Print online preserved", router.includes("METHOD_NOZOM_PRINT") && router.includes("request_print_job"));
check("reconnect revision once", index.includes("on_reconnect") && index.includes("__nozom_pos_print_reconnect_pending"));
check("no Print Formats button in status_ui", !/Print Formats/i.test(status) && !/refresh_print_formats/.test(status));
check("preload still prepares at boot", preload.includes("print_cache") && preload.includes("refresh"));
check("cache bilingual + render validate", cache.includes('languages = LANGS') || cache.includes('["en", "ar"]'));
check("cache invalidate unauthorized", cache.includes("unauthorized") && cache.includes("invalidated"));
check("engine validate_render readiness", engine.includes("validate_render"));
check("engine printview style shell", engine.includes("nozom-printview-style") && engine.includes("letterhead_html"));
check("fixture receipt has format_address_plain or", (receiptFixture.html || "").includes('format_address_plain(doc.address_display or doc.shipping_address'));
check("version target 16.10.x", /__version__\s*=\s*"16\.10\.\d+"/.test(read("__init__.py")));

console.log("\n===== Stage 43 Jinja parser =====");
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
	Boolean,
	parseInt,
	parseFloat,
};
sb.nozom_pos = { address_format: { plain_text: (h, j) => String(h || "").replace(/<br\s*\/?>/gi, j || "\n").replace(/<[^>]+>/g, "") } };
load_script("public/js/offline/print_jinja.js", sb);
load_script("public/js/offline/print_engine.js", sb);

const J = sb.nozom_pos.offline.print_jinja;
const E = sb.nozom_pos.offline.print_engine;

const helpers = {
	format_address_plain(addr, sep) {
		return sb.nozom_pos.address_format.plain_text(addr || "", sep || ", ");
	},
	get_company_tax_id: () => "100000000000003",
	get_cashier_name: () => "Cashier One",
	get_pos_profile_print_logo: () => "data:image/png;base64,aaa",
	get_pos_profile_print_logo_max_height: () => "55px",
	payment_status_key: () => "Fully Paid",
	get_receipt_remaining_formatted: () => "0.00 AED",
	is_safe_location_url: (u) => /^https?:\/\//i.test(u || ""),
	get_delivery_location_qr_img: () => "",
};

// Critical Stage 43 receipt failure case
const addrTpl = `{% set addr_body = format_address_plain(doc.address_display or doc.shipping_address, "، ") %}{{ addr_body }}`;
check(
	"format_address_plain nested or + Arabic joiner",
	J.render(addrTpl, { doc: { address_display: "", shipping_address: "Street 1<br>City" } }, helpers) ===
		"Street 1، City"
);
check(
	"or returns first truthy value not boolean",
	J.render(`{{ "%.2f"|format(item.rate or item.price_list_rate or 0) }}`, {
		item: { rate: 0, price_list_rate: 12.5 },
	}) === "12.50"
);
check(
	"phone or chain",
	J.render(`{% set phone = doc.contact_mobile or doc.mobile_no or "" %}{{ phone }}`, {
		doc: { contact_mobile: "", mobile_no: "050" },
	}) === "050"
);

let closed = false;
try {
	J.render("{{ unknown_helper(1) }}", {}, helpers);
} catch (e) {
	closed = e.nozom_code === "OFFLINE_PRINT_FORMAT_UNSUPPORTED";
}
check("fail closed unsupported helper", closed);

console.log("\n===== Stage 43 visual parity vs fixture templates =====");
const printStyle = `
.print-format { font-family: Arial, "Noto Sans Arabic", sans-serif; }
@media print { .print-format p { margin: 1px; } }
`;
const pkg = {
	ok: true,
	package_id: "pkg43",
	package_revision: "rev43",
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
		print_logo_data_uri: "data:image/png;base64,aaa",
		print_logo_url: "/files/logo.png",
		print_logo_max_height: "55px",
		cashier_display_name: "Cashier One",
		currency: "AED",
		currency_precision: 2,
		date_format: "dd-mm-yyyy",
		time_format: "HH:mm:ss",
		timezone: "Asia/Dubai",
		language: "en",
		layout_direction: "ltr",
		letterhead_html: "",
		letterhead_footer: "",
	},
	receipt: {
		name: "POS RECEIPT",
		html: receiptFixture.html,
		css: receiptFixture.css || "",
		print_style: printStyle,
		revision: "r43",
		margins: { top: 2, bottom: 2, left: 2, right: 2 },
		compatibility: { ok: true },
	},
	kitchen: {
		name: "POS Kitchen Print",
		html: kitchenFixture.html,
		css: kitchenFixture.css || "",
		print_style: printStyle,
		revision: "k43",
		margins: { top: 15, bottom: 15, left: 15, right: 15 },
		compatibility: { ok: true },
	},
	compatibility: { ok: true },
};

const tx = {
	id: "loc-43",
	local_receipt_no: "LOC-20261127-00043",
	status: "QUEUED",
	company: "HTC",
	pos_profile: "POS-1",
	currency: "AED",
	customer_name: "Walk-in",
	created_at: "2026-11-26T22:00:00.000Z",
	net_total: 45,
	total_taxes_and_charges: 2.25,
	grand_total: 47.25,
	rounded_total: 47.25,
	paid_amount: 50,
	change_amount: 2.75,
	outstanding_amount: 0,
	discount_amount: 0,
	nozom_order_number: "A-43",
	address_display: "Dubai Marina<br>Tower 1",
	shipping_address: "",
	nozom_address_title_snapshot: "Home",
	items: [
		{
			item_code: "ITEM-A",
			item_name: "Item A",
			qty: 3,
			rate: 0,
			price_list_rate: 15,
			amount: 45,
			discount_percentage: 0,
			notes: "No onion",
		},
	],
	taxes: [{ account_head: "VAT", rate: 5, tax_amount: 2.25 }],
	payments: [{ mode_of_payment: "Cash", amount: 50 }],
};

let receiptHtml = "";
let kitchenHtml = "";
let receiptErr = null;
try {
	receiptHtml = E.render_html(tx, pkg, { kitchen: false }).html;
} catch (e) {
	receiptErr = e;
}
check("receipt renders real POS RECEIPT template", !receiptErr && receiptHtml.includes("TAX INVOICE"));
check("receipt includes company + TRN", receiptHtml.includes("HTC") && receiptHtml.includes("100000000000003"));
check("receipt includes logo data uri", receiptHtml.includes("data:image/png;base64,aaa"));
check("receipt includes address with Arabic joiner path", receiptHtml.includes("Dubai Marina") && receiptHtml.includes("Home"));
check("receipt rate or price_list_rate", receiptHtml.includes("15.00") || receiptHtml.includes("15"));
check("receipt VAT + payments + change", receiptHtml.includes("VAT") && receiptHtml.includes("Cash") && receiptHtml.includes("Change"));
check("receipt printview style injected", receiptHtml.includes("nozom-printview-style"));
check("receipt page size/margins from template", receiptHtml.includes("80mm") || receiptHtml.includes("@page"));
check("receipt bilingual labels AR/EN", receiptHtml.includes("فاتورة") && receiptHtml.includes("Receipt"));
check("receipt RTL/LTR markers", receiptHtml.includes('dir="rtl"') || receiptHtml.includes("col-ar"));
check("receipt local ref without provisional banner", receiptHtml.includes("LOC-20261127-00043") && !receiptHtml.includes("Pending Sync") && !receiptHtml.includes("nozom-provisional-banner"));
check("receipt no remote http assets", !/src\s*=\s*["']https?:\/\//i.test(receiptHtml));

try {
	kitchenHtml = E.render_html(tx, pkg, { kitchen: true }).html;
} catch (e) {
	kitchenHtml = "";
}
check("kitchen renders real POS Kitchen Print", kitchenHtml.includes("Kitchen Order") || kitchenHtml.includes("طلب المطبخ"));
check("kitchen order number large", kitchenHtml.includes("A-43"));
check("kitchen has item notes", kitchenHtml.includes("No onion"));
check("kitchen no financial amounts", !kitchenHtml.includes("47.25") && !kitchenHtml.includes("VAT (5"));

const vr = E.validate_render(pkg);
check("readiness validates receipt+kitchen render", vr.ok === true);
check("kitchen success alone is not enough contract", engine.includes("validate_render") && vr.receipt && vr.kitchen);

// Synced online identity — no provisional banner
const synced = {
	...tx,
	status: "SYNCED",
	server_name: "ACC-PSINV-2026-0043",
	server_doctype: "POS Invoice",
};
const syncedHtml = E.render_html(synced, pkg).html;
check("synced uses server identity", syncedHtml.includes("ACC-PSINV-2026-0043"));
check("synced has no provisional banner", !syncedHtml.includes("Pending Sync") && !syncedHtml.includes("nozom-provisional-banner"));

// AR package layout direction
const arPkg = {
	...pkg,
	scope: { ...pkg.scope, language: "ar" },
	prepared: { ...pkg.prepared, language: "ar", layout_direction: "rtl" },
};
const arHtml = E.render_html(synced, arPkg).html;
check("AR package sets dir=rtl", arHtml.includes('dir="rtl"'));

// Perf contract: no per-invoice template fetch in router local path
check(
	"router local path uses snapshot not printview template",
	router.includes("get_invoice_print_snapshot") && !router.includes("printview?")
);
check(
	"no auto-reprint after sync",
	!read("public/js/offline/sync_worker.js").includes("print_receipt") &&
		!read("public/js/offline/sync_worker.js").includes("local_print")
);

// Network request count contract (source-level): refresh uses packages once; revision check otherwise
check("revision check before full download", cache.includes("check_print_revisions") && cache.includes("unchanged"));
check("bilingual single prepare call", cache.includes("prepare_print_packages"));

console.log(`\nStage 43 JS: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

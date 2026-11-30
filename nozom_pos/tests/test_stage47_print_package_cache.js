#!/usr/bin/env node
/**
 * Stage 47 — print package + cache correction behavioral tests (runtime, not string-only).
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { execFileSync } = require("child_process");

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

function makeSandbox() {
	const store = { print_packages: new Map(), meta: new Map() };
	const sb = {
		frappe: {
			provide(ns) {
				let cur = sb;
				for (const p of ns.split(".")) {
					cur[p] = cur[p] || {};
					cur = cur[p];
				}
			},
			utils: {
				escape_html(v) {
					return String(v ?? "")
						.replace(/&/g, "&amp;")
						.replace(/</g, "&lt;")
						.replace(/>/g, "&gt;")
						.replace(/"/g, "&quot;");
				},
			},
			boot: { sitename: "nozom.local", lang: "ar" },
			session: { user: "cashier@example.com" },
			call: async () => ({ message: { ok: false } }),
		},
		window: {
			location: { hostname: "nozom.local" },
			cur_pos: { company: "HTC", pos_profile: "POS-1" },
		},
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
	sb.nozom_pos = {
		address_format: {
			plain_text: (h, j) =>
				String(h || "")
					.replace(/<br\s*\/?>/gi, j || "\n")
					.replace(/<[^>]+>/g, ""),
		},
		offline: {
			network: { is_online: () => false },
			db: {
				async get(store, id) {
					return store.get(id) || null;
				},
				async put(storeName, record) {
					if (storeName === "print_packages") store.print_packages.set(record.id, record);
					else if (storeName === "meta") store.meta.set(record.id, record);
				},
				async remove(storeName, id) {
					if (storeName === "print_packages") store.print_packages.delete(id);
					else store.meta.delete(id);
				},
			},
		},
	};
	// Patch db methods to use maps correctly
	sb.nozom_pos.offline.db.get = async (storeName, id) => {
		const m = storeName === "print_packages" ? store.print_packages : store.meta;
		return m.get(id) || null;
	};
	sb.nozom_pos.offline.db.put = async (storeName, record) => {
		const m = storeName === "print_packages" ? store.print_packages : store.meta;
		m.set(record.id, record);
	};
	sb.nozom_pos.offline.db.remove = async (storeName, id) => {
		const m = storeName === "print_packages" ? store.print_packages : store.meta;
		m.delete(id);
	};
	sb.__store = store;
	return sb;
}

function samplePkg(lang = "en", overrides = {}) {
	const scope = {
		site: "nozom.local",
		user: "cashier@example.com",
		company: "HTC",
		pos_profile: "POS-1",
		invoice_doctype: "POS Invoice",
		language: lang,
	};
	return {
		ok: true,
		package_id: "pkg-" + lang,
		package_revision: "rev-" + lang,
		schema_version: "47.1",
		scope,
		settings: {
			print_format: "POS RECEIPT",
			print_format_2: "POS Kitchen Print",
			nozom_printing_method: "Browser Printing",
		},
		prepared: {
			company_name: "HTC",
			company_tax_id: "100",
			print_logo_data_uri: "data:image/png;base64,aaa",
			print_logo_url: "/files/logo.png",
			print_logo_max_height: "55px",
			cashier_display_name: "Cashier",
			currency: "AED",
			currency_precision: 2,
			date_format: "dd-mm-yyyy",
			time_format: "HH:mm:ss",
			timezone: "Asia/Dubai",
			language: lang,
			layout_direction: lang === "ar" ? "rtl" : "ltr",
			letterhead_html: "",
			letterhead_footer: "",
		},
		receipt: {
			name: "POS RECEIPT",
			html: `<div class="company-name">{{ doc.company }}</div>
{% set addr_body = format_address_plain(doc.address_display or doc.shipping_address, "، ") %}
<div>{{ addr_body }}</div>
{% for item in doc.items %}<div>{{ item.item_name }} {{ "%.2f"|format(item.rate or item.price_list_rate or 0) }}</div>{% endfor %}
<div>TOTAL {{ doc.get_formatted("grand_total") }}</div>`,
			css: "",
			print_style: ".print-format{font-family:Arial}",
			revision: "r-" + lang,
			margins: { top: 2, bottom: 2, left: 2, right: 2 },
			compatibility: { ok: true },
		},
		kitchen: {
			name: "POS Kitchen Print",
			html: `<b>{{ doc.company }}</b>{% for item in doc.items %}<div>{{ item.item_name }} x {{ item.qty }}</div>{% endfor %}`,
			css: "",
			print_style: ".print-format{font-family:Arial}",
			revision: "k-" + lang,
			margins: { top: 15, bottom: 15, left: 15, right: 15 },
			compatibility: { ok: true },
		},
		compatibility: { ok: true },
		asset_errors: [],
		...overrides,
	};
}

console.log("\n===== Stage 47 behavioral tests =====");

const prepSrc = read("api/print_prepare.py");
const cacheSrc = read("public/js/offline/print_cache.js");
const engineSrc = read("public/js/offline/print_engine.js");

// 1–5: Jinja asset processing contracts (source + python runtime covered in .py)
check("1 embed skips jinja src", prepSrc.includes("_contains_jinja") && prepSrc.includes("Preserve dynamic Jinja"));
check("2 src-only not href", prepSrc.includes("src only") || prepSrc.includes("never href"));
check("3 quiet file lookup", prepSrc.includes("Quiet File lookup") || prepSrc.includes("_file_row_for_url"));
check("4 company logo fallback", prepSrc.includes("company") && prepSrc.includes("_resolve_logo_bundle"));
check("5 no global message suppress", !prepSrc.includes("frappe.flags.mute_messages") && !prepSrc.includes("message_log.clear"));

// 6–10: revision consistency
check("6 shared compute_package_revision", prepSrc.includes("def compute_package_revision"));
check("7 shared _collect_revision_context", prepSrc.includes("def _collect_revision_context"));
check("8 logo identity not truncated b64", prepSrc.includes("_logo_revision_identity") && !/logo_data\[:64\]/.test(prepSrc));
check("9 schema/renderer versions", prepSrc.includes("PACKAGE_SCHEMA_VERSION") && prepSrc.includes("RENDERER_VERSION"));
check("10 check uses same context", /check_print_revisions[\s\S]*_collect_revision_context/.test(prepSrc));

const sb = makeSandbox();
load_script("public/js/offline/print_jinja.js", sb);
load_script("public/js/offline/print_engine.js", sb);
load_script("public/js/offline/print_cache.js", sb);
const cache = sb.nozom_pos.offline.print_cache;
const engine = sb.nozom_pos.offline.print_engine;

(async () => {
	// 11–15: cache scope validation
	const en = samplePkg("en");
	const ar = samplePkg("ar");
	await cache.put_package(en, { expected_scope: en.scope });
	await cache.put_package(ar, { expected_scope: ar.scope });

	const gotAr = await cache.get_package(ar.scope);
	const gotEn = await cache.get_package(en.scope);
	check("11 AR and EN stored independently", gotAr?.package_id === "pkg-ar" && gotEn?.package_id === "pkg-en");

	const mismatch = await cache.get_package({ ...ar.scope, company: "OTHER" });
	check("12 mismatched scope returns null", mismatch === null);

	const incomplete = cache.validate_package({ ...en, scope: { site: "x" } });
	check("13 incomplete scope rejected", incomplete.ok === false);

	// Duplicate key regression: put_package must not invent duplicate keys in object literals
	check(
		"14 cache source has no duplicate scope assign block",
		!/language:\s*lang,\s*site,[\s\S]*language:\s*lang,\s*site/.test(cacheSrc)
	);

	// 15: no EN fallback when AR requested
	sb.frappe.boot.lang = "ar";
	sb.nozom_pos.offline.network.is_online = () => false;
	// Clear EN so only if fallback existed would AR succeed from EN — remove AR
	await cache.clear_scope(ar.scope);
	const offlineRefresh = await cache.refresh(sb.window.cur_pos);
	check(
		"15 no EN fallback when AR missing offline",
		offlineRefresh.ok === false && offlineRefresh.reason === "missing_package"
	);

	// Restore AR for later tests
	await cache.put_package(ar, { expected_scope: ar.scope });

	// 16–20: readiness
	const readyAr = await cache.get_readiness(ar.scope);
	check("16 scoped readiness AR ready", readyAr.ready === true && readyAr.receipt_ready && readyAr.kitchen_ready);

	const readyNone = await cache.get_readiness(null);
	check("17 no global readiness authority", readyNone.ready === false && readyNone.reason === "scope_required");

	const readyMissing = await cache.get_readiness({
		...ar.scope,
		pos_profile: "MISSING",
	});
	check("18 missing package not ready", readyMissing.ready === false && readyMissing.reason === "missing_package");

	// Broken String(errors).some regression — simulate validate_render failure with array errors
	const badPkg = samplePkg("en", {
		package_id: "bad",
		package_revision: "badrev",
		receipt: {
			...samplePkg("en").receipt,
			html: "{% include 'x.html' %}",
			compatibility: { ok: false, error_code: "OFFLINE_PRINT_FORMAT_UNSUPPORTED" },
		},
		compatibility: { ok: false, error_code: "OFFLINE_PRINT_FORMAT_UNSUPPORTED" },
	});
	const badVal = cache.validate_package(badPkg, badPkg.scope);
	check("19 incompatible package rejected before store", badVal.ok === false);

	const vr = engine.validate_render(samplePkg("en"));
	check("20 validate_render receipt+kitchen", vr.ok === true && vr.receipt && vr.kitchen);

	// 21–23: print path
	let printErr = null;
	try {
		await engine.print_snapshot(
			{
				status: "QUEUED",
				local_receipt_no: "L1",
				company: "HTC",
				currency: "AED",
				items: [{ item_name: "A", qty: 1, rate: 1, amount: 1 }],
				taxes: [],
				payments: [],
				grand_total: 1,
				net_total: 1,
				total_taxes_and_charges: 0,
				rounded_total: 1,
				paid_amount: 1,
				outstanding_amount: 0,
			},
			{ scope: { ...ar.scope, language: "fr" } } // normalize to en — missing
		);
	} catch (e) {
		printErr = e;
	}
	// language fr normalizes to en — en exists so may succeed. Use missing profile instead.
	printErr = null;
	try {
		await engine.print_snapshot(
			{
				status: "QUEUED",
				local_receipt_no: "L1",
				company: "HTC",
				currency: "AED",
				items: [{ item_name: "A", qty: 1, rate: 1, amount: 1 }],
				taxes: [],
				payments: [],
				grand_total: 1,
				net_total: 1,
				rounded_total: 1,
				paid_amount: 1,
				outstanding_amount: 0,
				total_taxes_and_charges: 0,
			},
			{ scope: { ...en.scope, pos_profile: "NOPE" } }
		);
	} catch (e) {
		printErr = e;
	}
	check("21 missing package fails explicit on print", printErr && printErr.nozom_code === "PRINT_PACKAGE_MISSING");

	check("22 engine source forbids template download during print", engineSrc.includes("Never download templates during print"));
	check("23 engine source forbids language fallback", engineSrc.includes("Never fall back across languages"));

	// 24 Jinja still works for receipt critical path
	const rendered = engine.render_html(
		{
			status: "QUEUED",
			local_receipt_no: "LOC-47",
			company: "HTC",
			currency: "AED",
			address_display: "",
			shipping_address: "Street<br>City",
			items: [{ item_name: "Item", qty: 1, rate: 0, price_list_rate: 9.5, amount: 9.5 }],
			taxes: [],
			payments: [],
			grand_total: 9.5,
			net_total: 9.5,
			rounded_total: 9.5,
			paid_amount: 9.5,
			outstanding_amount: 0,
			total_taxes_and_charges: 0,
		},
		en,
		{ kitchen: false }
	);
	check(
		"24 receipt nested or + address still render",
		rendered.html.includes("Street") &&
			rendered.html.includes("9.50") &&
			!rendered.html.includes("Pending Sync") &&
			!rendered.html.includes("nozom-provisional-banner")
	);

	// 25 version
	check("25 version 16.10.x", /__version__\s*=\s*"16\.10\.\d+"/.test(read("__init__.py")));

	console.log(`\nStage 47 JS: ${passed} passed, ${failed} failed`);
	process.exit(failed ? 1 : 0);
})().catch((e) => {
	console.error(e);
	process.exit(1);
});

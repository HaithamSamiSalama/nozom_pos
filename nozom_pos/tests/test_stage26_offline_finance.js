#!/usr/bin/env node
/**
 * Stage 26 — client concurrency, totals safety, queue recovery contracts.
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

console.log("\n===== Stage 26 source contracts =====");
const sync = read("public/js/offline/sync_worker.js");
const totals = read("public/js/offline/totals.js");
const txq = read("public/js/offline/tx_queue.js");
const offline_py = read("api/offline.py");
const finance_py = read("api/offline_finance.py");

check("same-tab running set before await", /running\s*=\s*true/.test(sync) && sync.indexOf("running = true") < sync.indexOf("await acquire_lease"));
check("lease fail closed", sync.includes("lease_storage_failed") || sync.includes("Never fail open") || /fail closed/i.test(sync));
check("web locks preferred", sync.includes("navigator.locks") || sync.includes("acquire_web_lock"));
check("no recursive network flush", !/on_change\(\(net\)\s*=>\s*\{[^}]*flush\(\)/s.test(sync) || sync.includes("on_browser_online()"));
check("stale SYNCING recovery", txq.includes("recover_stale_syncing"));
check("queue scope isolation", txq.includes("scope_match"));
check("tax metadata in payload", txq.includes("taxes_and_charges") && txq.includes("included_in_print_rate"));
check("address_explicitly_empty", txq.includes("address_explicitly_empty"));
check("totals blocks unsupported tax", totals.includes("tax_mode_assessment"));
check("server financial mismatch path", offline_py.includes("FINANCIAL_MISMATCH") || finance_py.includes("FINANCIAL_MISMATCH"));
check("idempotency lock", offline_py.includes("acquire_idempotency_lock"));
check("commit after success", offline_py.includes("frappe.db.commit()"));
check("full rollback on db abort", offline_py.includes("frappe.db.rollback()"));
check("authorized tax apply", offline_py.includes("apply_authorized_taxes"));
check("version 16.10.20 or newer", Number(read("__init__.py").match(/__version__\s*=\s*"16\.10\.(\d+)"/)?.[1] ?? -1) >= 20);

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
		boot: { sitename: "nozom.local" },
		session: { user: "cashier@example.com" },
		meta: { get_field_precision: () => 2 },
		utils: {},
		show_alert() {},
	},
	erpnext: { PointOfSale: { get_invoice_total: (doc) => doc.rounded_total || doc.grand_total } },
	window: {},
	console,
	flt: (v) => Number(v) || 0,
	cint: (v) => parseInt(v, 10) || 0,
	cstr: (v) => (v == null ? "" : String(v)),
	__: (s) => s,
	Math,
	Number,
	String,
	Array,
	Object,
	Set,
	Map,
	JSON,
	Date,
	isFinite,
};
sb.window = sb;
sb.nozom_pos = { offline: {} };
sb.frappe.provide("nozom_pos.offline");

load_script("public/js/offline/totals.js", sb);

console.log("\n===== Stage 26 totals behavior =====");
const totals_api = sb.nozom_pos.offline.totals;

const exclusive = {
	items: [{ qty: 3, rate: 15, conversion_factor: 1 }],
	taxes: [{ charge_type: "On Net Total", rate: 5 }],
	conversion_rate: 1,
	disable_rounded_total: 1,
	paid_amount: 0,
	change_amount: 0,
};
totals_api.recalculate({ doc: exclusive });
check("exclusive 45 + 2.25 VAT", Math.abs(exclusive.net_total - 45) < 0.001 && Math.abs(exclusive.total_taxes_and_charges - 2.25) < 0.001);
check("grand 47.25", Math.abs(exclusive.grand_total - 47.25) < 0.001);

const inclusive = {
	items: [{ qty: 1, rate: 105, conversion_factor: 1 }],
	taxes: [{ charge_type: "On Net Total", rate: 5, included_in_print_rate: 1 }],
	conversion_rate: 1,
};
const assess = totals_api.tax_mode_assessment(inclusive);
check("tax-inclusive blocked offline", assess.supported === false);

const zero = {
	items: [{ qty: 1, rate: 10, conversion_factor: 1 }],
	taxes: [],
	conversion_rate: 1,
	disable_rounded_total: 1,
	paid_amount: 0,
	change_amount: 0,
};
totals_api.recalculate({ doc: zero });
check("zero tax allowed", Math.abs(zero.grand_total - 10) < 0.001 && zero._nozom_offline_tax_supported === true);

let threw = false;
try {
	totals_api.assert_offline_tax_supported(inclusive);
} catch (e) {
	threw = e.nozom_reason === "UNSUPPORTED_OFFLINE_TAX_MODE";
}
check("assert blocks checkout for inclusive", threw);

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
console.log("PASS stage26 offline finance client checks");

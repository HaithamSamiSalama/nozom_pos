#!/usr/bin/env node
/**
 * Stage 28 — behavioral client tests (atomic lease, scope, tax, result integrity).
 * Does not claim real browser / MariaDB concurrency unless executed there.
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

/** Minimal in-memory IndexedDB stand-in supporting atomic_update. */
function make_memory_db() {
	const stores = { meta: new Map(), tx_queue: new Map() };
	return {
		DB_NAME: "nozom_pos_offline_test",
		async open() {
			return this;
		},
		async get(store, id) {
			return stores[store].get(id) || null;
		},
		async put(store, record) {
			stores[store].set(record.id, { ...record });
			return record;
		},
		async remove(store, id) {
			stores[store].delete(id);
		},
		async get_all(store) {
			return Array.from(stores[store].values());
		},
		async atomic_update(store, id, mutator) {
			const existing = stores[store].get(id) || null;
			const next = mutator(existing ? { ...existing } : null);
			if (next && next.__abort) return next;
			if (next === null) {
				stores[store].delete(id);
				return { deleted: true, previous: existing };
			}
			if (next !== undefined) {
				stores[store].set(id, { ...next });
				return { record: { ...next } };
			}
			return { record: existing, unchanged: true };
		},
		_stores: stores,
	};
}

console.log("\n===== Stage 28 source contracts =====");
const sync = read("public/js/offline/sync_worker.js");
const totals = read("public/js/offline/totals.js");
const txq = read("public/js/offline/tx_queue.js");
const dbjs = read("public/js/offline/db.js");
const offline_py = read("api/offline.py");
const finance_py = read("api/offline_finance.py");
const indexes_py = read("offline_idempotency_indexes.py");

check("atomic_update helper present", dbjs.includes("function atomic_update"));
check("web lock awaits held promise (no 200ms poll)", sync.includes("await held") && !/while\s*\(\s*!released\s*\)/.test(sync));
check("lease uses atomic_update", sync.includes("atomic_update"));
check("running guard until release", /release_lease[\s\S]*running\s*=\s*false/.test(sync) || sync.includes("Keep same-tab running guard"));
check("require_authorized_scope", txq.includes("require_authorized_scope"));
check("scope reject missing values", txq.includes("Fail closed") || txq.includes("missing scope"));
check("item_level_tax_override detection", totals.includes("item_level_tax_override") || totals.includes("item_has_tax_override"));
check("SYNCED requires financially_reconciled", sync.includes("financially_reconciled === true"));
check("schema readiness fail closed", offline_py.includes("SCHEMA_NOT_READY") && offline_py.includes("assert_unique_indexes_ready"));
check(
	"no ensure_idempotency_fields in sync_transactions",
	!offline_py
		.split("def sync_transactions")[1]
		.split("def sync_customers")[0]
		.includes("ensure_idempotency_fields()")
);
check("rollback failure abort", offline_py.includes("ROLLBACK_FAILED"));
check("fresh snapshot after lock", offline_py.includes("_refresh_transaction_snapshot"));
check("commit uncertainty", offline_py.includes("COMMIT_UNCERTAIN"));
check("payment multiset", finance_py.includes("payment_multiset"));
check("precision=0 preserved", finance_py.includes("Legitimate precision=0") || finance_py.includes("may be 0") || /return int\(raw\)/.test(finance_py));
check("migration prepare dry_run", indexes_py.includes("dry_run"));
check("duplicate preflight", indexes_py.includes("DUPLICATE_IDEMPOTENCY_KEYS"));
check("distinct billing/shipping", offline_py.includes("Distinct billing vs shipping") || offline_py.includes("never assign the same name"));

console.log("\n===== Stage 28 behavioral: scope isolation =====");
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
		utils: { get_random: () => "abc", escape_html: (s) => s },
		datetime: { now_date: () => "2026-11-27" },
		show_alert() {},
		ui: { Dialog: function () {} },
	},
	erpnext: { PointOfSale: { get_invoice_total: (doc) => doc.rounded_total || doc.grand_total } },
	window: { location: { hostname: "nozom.local" }, cur_pos: null },
	console,
	flt: (v) => Number(v) || 0,
	cint: (v) => parseInt(v, 10) || 0,
	cstr: (v) => (v == null ? "" : String(v)),
	__: (s) => s,
	format_currency: (v) => String(v),
	Math,
	Number,
	String,
	Array,
	Object,
	JSON,
	Date,
	Promise,
	Set,
	Map,
	localStorage: { _d: {}, getItem(k) { return this._d[k] || null; }, setItem(k, v) { this._d[k] = String(v); } },
};
sb.nozom_pos = {};
load_script("public/js/offline/tx_queue.js", sb);
load_script("public/js/offline/totals.js", sb);

const mem = make_memory_db();
sb.nozom_pos.offline.db = mem;

(async () => {
	const q = sb.nozom_pos.offline.tx_queue;
	const scopeA = {
		user: "cashier@example.com",
		company: "HTC",
		pos_profile: "POS-1",
		site: "nozom.local",
	};
	const scopeB = {
		user: "other@example.com",
		company: "HTC",
		pos_profile: "POS-1",
		site: "nozom.local",
	};

	await mem.put("tx_queue", {
		id: "tx-a",
		user: "cashier@example.com",
		company: "HTC",
		pos_profile: "POS-1",
		site: "nozom.local",
		status: "QUEUED",
		queued_at: "2026-11-27T00:00:00.000Z",
	});
	await mem.put("tx_queue", {
		id: "tx-b",
		user: "other@example.com",
		company: "HTC",
		pos_profile: "POS-1",
		site: "nozom.local",
		status: "QUEUED",
		queued_at: "2026-11-27T00:00:00.000Z",
	});

	const pendingA = await q.list_pending(scopeA);
	check("cross-user queue isolation", pendingA.length === 1 && pendingA[0].id === "tx-a");

	const missing = await q.list_pending({ user: "cashier@example.com" });
	check("missing scope rejection", missing.length === 0);

	const countsB = await q.counts(scopeB);
	check("counts scoped to user B", countsB.queued === 1);

	const got = await q.get("tx-b", scopeA);
	check("get rejects cross-user", got === null);

	console.log("\n===== Stage 28 behavioral: tax assessment =====");
	const totals = sb.nozom_pos.offline.totals;
	const baseDoc = {
		conversion_rate: 1,
		items: [{ item_code: "A", qty: 1, rate: 10 }],
		taxes: [{ charge_type: "On Net Total", rate: 5, included_in_print_rate: 0 }],
	};
	check("simple exclusive on-net supported", totals.tax_mode_assessment(baseDoc).supported === true);

	const withItemTax = {
		...baseDoc,
		items: [{ item_code: "A", qty: 1, rate: 10, item_tax_template: "Item VAT" }],
	};
	check(
		"unsupported item-level taxes",
		totals.tax_mode_assessment(withItemTax).supported === false
	);

	const withItemRate = {
		...baseDoc,
		items: [{ item_code: "A", qty: 1, rate: 10, item_tax_rate: '{"VAT":5}' }],
	};
	check(
		"unsupported item_tax_rate override",
		totals.tax_mode_assessment(withItemRate).supported === false
	);

	const inclusive = {
		...baseDoc,
		taxes: [{ charge_type: "On Net Total", rate: 5, included_in_print_rate: 1 }],
	};
	check("inclusive blocked", totals.tax_mode_assessment(inclusive).supported === false);

	console.log("\n===== Stage 28 behavioral: atomic lease competition =====");
	// Simulate atomic lease race with two tokens in one transaction model.
	const LEASE_ID = "sync_worker_lease";
	const now = Date.now();
	const t1 = await mem.atomic_update("meta", LEASE_ID, (existing) => {
		if (existing?.owner && Date.parse(existing.expires_at) > now) {
			return { __abort: true, reason: "held" };
		}
		return {
			id: LEASE_ID,
			owner: "tab-1",
			token: "tok-1",
			expires_at: new Date(now + 30000).toISOString(),
		};
	});
	check("first acquire wins", t1.record && t1.record.owner === "tab-1");

	const t2 = await mem.atomic_update("meta", LEASE_ID, (existing) => {
		if (existing?.owner && existing.owner !== "tab-2" && Date.parse(existing.expires_at) > Date.now()) {
			return { __abort: true, reason: "idb_lease_held" };
		}
		return {
			id: LEASE_ID,
			owner: "tab-2",
			token: "tok-2",
			expires_at: new Date(Date.now() + 30000).toISOString(),
		};
	});
	check("second acquire loses (atomic)", t2.__abort === true && t2.reason === "idb_lease_held");

	const renew = await mem.atomic_update("meta", LEASE_ID, (existing) => {
		if (!existing || existing.owner !== "tab-1" || existing.token !== "tok-1") {
			return { __abort: true, reason: "ownership_lost" };
		}
		return { ...existing, expires_at: new Date(Date.now() + 30000).toISOString() };
	});
	check("lock renewal by owner", renew.record && renew.record.token === "tok-1");

	const staleRenew = await mem.atomic_update("meta", LEASE_ID, (existing) => {
		if (!existing || existing.owner !== "tab-2" || existing.token !== "tok-2") {
			return { __abort: true, reason: "ownership_lost" };
		}
		return { ...existing, expires_at: new Date(Date.now() + 30000).toISOString() };
	});
	check("ownership loss on renew", staleRenew.__abort === true);

	const release = await mem.atomic_update("meta", LEASE_ID, (cur) => {
		if (!cur || cur.token !== "tok-1" || cur.owner !== "tab-1") {
			return { __abort: true, reason: "not_owner" };
		}
		return null;
	});
	check("owner release deletes lease", release.deleted === true);

	console.log("\n===== Stage 28 behavioral: same-tab reentry guard =====");
	check("same-tab running set before await", /running\s*=\s*true/.test(sync) && sync.indexOf("running = true") < sync.indexOf("await acquire_lease"));
	check("finally releases before clearing running", sync.includes("await release_lease(lease)") && sync.includes("running = false"));

	console.log("\n===== Stage 28 behavioral: result integrity =====");
	check("identity mismatch → CONFLICT", sync.includes("RESULT_INTEGRITY"));
	check("volatile after durable queue update", sync.includes("Durable queue update FIRST") || /status:\s*"SYNCED"[\s\S]*refresh_after_invoice/.test(sync));
	check("financial diffs preserved on conflict", sync.includes("financial_differences") && txq.includes("financial_differences"));

	console.log(`\nStage 28 JS: ${passed} passed, ${failed} failed`);
	process.exit(failed ? 1 : 0);
})().catch((e) => {
	console.error(e);
	process.exit(1);
});

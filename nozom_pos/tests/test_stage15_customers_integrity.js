/**
 * Stage 15 Part A — customer/address integrity behavioral + source contracts.
 * Run: node nozom_pos/tests/test_stage15_customers_integrity.js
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

function read(rel) {
	return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

console.log("\n===== Stage 15 customer/address integrity =====");

const api = read("api/customers.py");
const address_api = read("api/address.py");
const snap = read("public/js/offline/customer_snapshot.js");
const cust_store = read("public/js/offline/customer_store.js");
const addr_store = read("public/js/offline/address_store.js");

check("permission sig has no [:200] truncation", !api.includes("sorted(permitted)[:200]"));
check("uses _permitted_names helper", api.includes("def _permitted_names"));
check("distinguishes unrestricted", api.includes("unrestricted"));
check("document-level has_permission filter", api.includes("_filter_readable"));
check("canonical address pairs", api.includes("_list_eligible_address_pairs"));
check("master read permission assert", api.includes("_assert_master_read_permissions"));
check("manifest returns group_sig", api.includes('"group_sig"'));
check(
	"eligibility tracks disabled/link identity signals",
	api.includes("_disabled_customer_identity_sig") ||
		api.includes("_customer_link_identity_sig") ||
		api.includes("disabled_cnt")
);

check("address update preserves links comment/logic", address_api.includes("Preserve existing Dynamic Links") || address_api.includes("existing_links"));
check("address flags only when explicit", address_api.includes('if "is_primary_address" in payload'));
check("legacy get_customer_addresses uses get_list", /get_customer_addresses[\s\S]*frappe\.get_list/.test(address_api));

check("client persists group mapping", snap.includes("persist_group_mapping"));
check("group_sig mismatch not fatal", snap.includes("never reject on group_sig") || snap.includes("server-canonical"));
check("page validation present", snap.includes("validate_snapshot_page"));
check("unique page identity check", snap.includes("assert_unique_page_ids"));
check("cleanup re-reads active meta", snap.includes("active_after"));

check("customer get removes name-only fallback", !/get_all\(\"customers\"\)\)\.find\(\(r\) => r\.name === name\)/.test(cust_store));
check("address get removes name-only fallback", !/get_all\(\"addresses\"\)\)\.find\(\(r\) => r\.name === name\)/.test(addr_store));
check("customer search pending-only without memory", cust_store.includes("Never return legacy SYNCED overlays") || cust_store.includes("only expose pending"));
check("snapshot-only get via memory", cust_store.includes("_from_snapshot"));

// Lightweight runtime: shared address pair identity + disabled exclusion semantics via pure helpers
function make_sandbox() {
	const sandbox = {
		frappe: {
			provide(ns) {
				const parts = String(ns).split(".");
				let cur = sandbox;
				for (const p of parts) {
					cur[p] = cur[p] || {};
					cur = cur[p];
				}
				return cur;
			},
			session: { user: "u1@example.com" },
			boot: { sitename: "nozom.local" },
		},
		cint: (v) => parseInt(v, 10) || 0,
		cstr: (v) => (v == null ? "" : String(v)),
		console,
		window: null,
		globalThis: null,
		encodeURIComponent,
		navigator: {},
	};
	sandbox.window = sandbox;
	sandbox.globalThis = sandbox;
	return sandbox;
}

const sb = make_sandbox();
vm.runInNewContext(read("public/js/offline/customer_snapshot.js"), sb, {
	filename: "customer_snapshot.js",
});
const cs = sb.nozom_pos.offline.customer_snapshot;

const raw_sig = cs.group_sig_from_settings({
	customer_groups: [{ name: "row-1", customer_group: "Retail" }],
});
check("group_sig uses customer_group not row name", raw_sig === "Retail");

const key_a = cs.scope_key({
	site: "s",
	user: "u",
	company: "c",
	pos_profile: "p",
	group_sig: "Retail,Retail Child",
});
const key_b = cs.scope_key({
	site: "s",
	user: "u",
	company: "c",
	pos_profile: "p",
	group_sig: "Retail",
});
check("nested group scope differs from raw", key_a !== key_b);

let threw = false;
try {
	cs.assert_scope_identity_compatible(
		{ site: "s", user: "u", company: "c", pos_profile: "p", group_sig: "Retail" },
		{ site: "s", user: "u", company: "c", pos_profile: "p", group_sig: "Retail,Child" }
	);
} catch (e) {
	threw = true;
}
check("nested group_sig does not throw identity mismatch", threw === false);

threw = false;
try {
	cs.assert_scope_identity_compatible(
		{ site: "s", user: "u1", company: "c", pos_profile: "p", group_sig: "*" },
		{ site: "s", user: "u2", company: "c", pos_profile: "p", group_sig: "*" }
	);
} catch (e) {
	threw = true;
}
check("cross-user scope mismatch blocked", threw === true);

const controller = read("public/js/pos_controller.js");
check(
	"pos_controller maps customer_group not row.name",
	controller.includes("group.customer_group || group.name") &&
		!/customer_groups\.map\(\(group\) => group\.name\)/.test(controller)
);

const version = read("__init__.py");
check("version is 16.10.x", /__version__\s*=\s*"16\.10\.\d+"/.test(version));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
console.log("PASS stage15 customer/address integrity checks");

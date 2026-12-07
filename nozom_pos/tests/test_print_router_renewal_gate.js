/**
 * Targeted check: technical NOZOM Print errors must not open renewal UI.
 * Billing/renewal dialogs only when renew_required === true.
 */
const fs = require("fs");
const path = require("path");

const routerPath = path.join(
	__dirname,
	"..",
	"public",
	"js",
	"printing",
	"print_router.js"
);
const src = fs.readFileSync(routerPath, "utf8");

function assert(cond, msg) {
	if (!cond) {
		console.error("FAIL:", msg);
		process.exit(1);
	}
	console.log("PASS:", msg);
}

assert(
	src.includes("msg.renew_required === true"),
	"print_router gates renewal dialog on renew_required === true"
);
assert(
	src.includes("show_renew_dialog(msg.message, msg.billing_url)"),
	"renewal dialog still available for entitlement denials"
);

const nozomPrintFn = src.slice(src.indexOf("async function nozom_print"));
const failureBlock = nozomPrintFn.slice(
	nozomPrintFn.indexOf("if (!msg.ok)"),
	nozomPrintFn.indexOf("const job = msg.job")
);
assert(
	failureBlock.includes("renew_required === true"),
	"failure path checks renew_required before show_renew_dialog"
);
assert(
	failureBlock.includes('title: __("NOZOM Print")'),
	"technical failures use msgprint, not renewal title"
);
assert(
	!/if\s*\(\s*!msg\.ok\s*\)\s*\{\s*show_renew_dialog/.test(failureBlock),
	"technical !msg.ok path no longer always opens renewal dialog"
);

// Connect-device path: entitlement denial → renew; signing errors → msgprint.
assert(
	src.includes("info.entitlement?.ok === false"),
	"connect_device shows renew only for entitlement denial"
);
assert(
	src.includes("info.signing_error"),
	"connect_device surfaces signing_error without renewal for technical failures"
);

console.log("All print_router renewal-gate checks passed.");

#!/usr/bin/env node
/**
 * Stage 50 — QR code + print layout cleanup (behavioral, runtime).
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

function makeCanvasMock() {
	return function createElement(tag) {
		if (tag !== "canvas") return { tagName: tag };
		const state = { w: 0, h: 0, pixels: null };
		const canvas = {
			get width() {
				return state.w;
			},
			set width(v) {
				state.w = v;
				state.pixels = new Uint8ClampedArray(v * v * 4);
				for (let i = 0; i < state.pixels.length; i += 4) {
					state.pixels[i] = 255;
					state.pixels[i + 1] = 255;
					state.pixels[i + 2] = 255;
					state.pixels[i + 3] = 255;
				}
			},
			get height() {
				return state.h;
			},
			set height(v) {
				state.h = v;
			},
			getContext() {
				return {
					fillStyle: "#ffffff",
					fillRect(x, y, w, h) {
						const dark = String(this.fillStyle).toLowerCase().includes("0");
						for (let yy = y; yy < y + h; yy++) {
							for (let xx = x; xx < x + w; xx++) {
								if (xx < 0 || yy < 0 || xx >= state.w || yy >= state.h) continue;
								const i = (yy * state.w + xx) * 4;
								if (dark) {
									state.pixels[i] = 0;
									state.pixels[i + 1] = 0;
									state.pixels[i + 2] = 0;
								} else {
									state.pixels[i] = 255;
									state.pixels[i + 1] = 255;
									state.pixels[i + 2] = 255;
								}
								state.pixels[i + 3] = 255;
							}
						}
					},
				};
			},
			toDataURL() {
				// Encode pixel buffer as base64 JSON payload for deterministic decode tests.
				const b64 = Buffer.from(JSON.stringify({ w: state.w, h: state.h, p: Array.from(state.pixels) })).toString(
					"base64"
				);
				return "data:image/png;base64," + b64;
			},
			__state: state,
		};
		return canvas;
	};
}

function decodeMockPng(dataUrl) {
	const b64 = dataUrl.split(",")[1] || "";
	return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
}

function makeSandbox() {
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
			boot: { sitename: "nozom.local", lang: "en" },
			session: { user: "cashier@example.com" },
		},
		window: { location: { hostname: "nozom.local" }, cur_pos: { company: "HTC", pos_profile: "POS-1" } },
		document: { createElement: makeCanvasMock() },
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
		Buffer,
		Uint8ClampedArray,
	};
	sb.window.qrcode = undefined;
	sb.module = { exports: {} };
	sb.exports = sb.module.exports;
	sb.define = undefined;
	sb.nozom_pos = {
		address_format: {
			plain_text: (h, j) =>
				String(h || "")
					.replace(/<br\s*\/?>/gi, j || "\n")
					.replace(/<[^>]+>/g, ""),
		},
		offline: {},
	};
	return sb;
}

function load(sb, rel) {
	vm.runInNewContext(read(rel), sb, { filename: rel });
}

console.log("\n===== Stage 50 QR + banner cleanup =====");

const sb = makeSandbox();
load(sb, "public/js/offline/vendor_qrcode.js");
// vendor assigns window.qrcode
sb.window.qrcode = sb.window.qrcode || (typeof sb.qrcode !== "undefined" ? sb.qrcode : null);
// vendor file ends with: if(typeof window!=="undefined"&&...
load(sb, "public/js/offline/qr.js");
load(sb, "public/js/offline/print_jinja.js");
load(sb, "public/js/offline/print_engine.js");

const QR = sb.nozom_pos.offline.qr;
const J = sb.nozom_pos.offline.print_jinja;
const E = sb.nozom_pos.offline.print_engine;

const LOC = "https://maps.example.com/?q=25.2048,55.2708";
const BAD = "javascript:alert(1)";

// 1 root cause: trusted marker required
check("1 trusted_print_html exists", typeof QR.trusted_print_html === "function");
check("2 img_html returns bare img", /^<img /.test(QR.img_html(LOC)));

const trusted = QR.trusted_print_html(LOC);
check(
	"3 trusted marker narrow",
	trusted && trusted.__nozom_trusted_qr === true && typeof trusted.html === "string" && trusted.html.includes("data:image/png;base64,")
);

// 4 empty / unsafe → no QR
check("4 empty location yields empty", QR.img_html("") === "" && QR.trusted_print_html("") === "");
check("5 unsafe URL rejected", QR.img_html(BAD) === "" && QR.sanitize(BAD) === "");

// 6 decode: PNG pattern matches matrix for the same URL (offline, no network)
const png = QR.to_png_data_url(LOC, { cell: 6, margin: 2 });
const decoded = decodeMockPng(png);
const qr = sb.window.qrcode(0, "M");
qr.addData(LOC);
qr.make();
const count = qr.getModuleCount();
const cell = 6;
const margin = 2;
let modulesMatch = decoded.w === (count + margin * 2) * cell;
if (modulesMatch) {
	for (let row = 0; row < count && modulesMatch; row++) {
		for (let col = 0; col < count; col++) {
			const x = (col + margin) * cell + Math.floor(cell / 2);
			const y = (row + margin) * cell + Math.floor(cell / 2);
			const i = (y * decoded.w + x) * 4;
			const dark = decoded.p[i] < 128;
			if (dark !== qr.isDark(row, col)) {
				modulesMatch = false;
				break;
			}
		}
	}
}
check("6 QR PNG encodes actual delivery URL matrix", modulesMatch);

const png2 = QR.to_png_data_url("https://maps.example.com/?q=1,2", { cell: 6, margin: 2 });
check("7 different URLs produce different QR payloads", png !== png2);

// 8–10 print jinja trusted vs XSS
const helpers = {
	get_delivery_location_qr_img(url) {
		return QR.trusted_print_html(url);
	},
	is_safe_location_url(url) {
		return QR.is_safe_url(url);
	},
	format_address_plain(a, j) {
		return sb.nozom_pos.address_format.plain_text(a, j);
	},
};
const tpl = `{% if loc and is_safe_location_url(loc) %}
<div class="split-labels"><span class="lbl-left">Delivery Location</span><span class="lbl-right">موقع التوصيل</span></div>
<div class="qr">{{ get_delivery_location_qr_img(loc) }}</div>
{% endif %}`;
const qrHtml = J.render(tpl, { loc: LOC }, helpers);
check("8 rendered QR is real img not escaped HTML", qrHtml.includes('<img alt="Delivery Location QR"') && !qrHtml.includes("&lt;img"));
check("9 no visible base64 as text entity", !qrHtml.includes("&lt;img") && qrHtml.includes("data:image/png;base64,"));
check(
	"10 no duplicate heading from QR helper",
	qrHtml.includes("split-labels") &&
		!qrHtml.includes("nozom-location-qr") &&
		!qrHtml.includes("font-weight:700") &&
		(qrHtml.match(/lbl-left">Delivery Location/g) || []).length === 1
);

const xss = J.render(`{{ doc.notes }}`, { doc: { notes: '<img src=x onerror=alert(1)>' } }, helpers);
check("11 customer HTML still escaped (XSS)", xss.includes("&lt;img") && !xss.includes("<img src=x"));

const fakeSafe = J.render(`{{ evil }}`, { evil: { __safe: true, html: "<script>alert(1)</script>" } }, helpers);
check("12 generic __safe without QR marker not trusted", fakeSafe.includes("&lt;script") || fakeSafe.includes("[object Object]") || !fakeSafe.includes("<script>alert"));

// Force object stringification path — escape_html on object becomes "[object Object]" which is safe
check(
	"12b no script execution markup from fake safe",
	!fakeSafe.includes("<script>alert(1)</script>")
);

const imgBypass = J.render(`{{ evil }}`, { evil: '<img src=x onerror=alert(1)>' }, helpers);
check("13 string starting with <img not trusted", imgBypass.includes("&lt;img"));

// 14–15 banner removal + local ref identity
const pkg = {
	ok: true,
	package_id: "p50",
	package_revision: "r50",
	scope: {
		site: "nozom.local",
		user: "cashier@example.com",
		company: "HTC",
		pos_profile: "POS-1",
		invoice_doctype: "POS Invoice",
		language: "en",
	},
	settings: { print_format: "POS RECEIPT", print_format_2: "POS Kitchen Print" },
	prepared: {
		company_name: "HTC",
		company_tax_id: "1",
		print_logo_data_uri: "",
		print_logo_max_height: "55px",
		cashier_display_name: "C",
		currency: "AED",
		currency_precision: 2,
		timezone: "Asia/Dubai",
		language: "en",
		layout_direction: "ltr",
		letterhead_html: "",
		letterhead_footer: "",
	},
	receipt: {
		name: "POS RECEIPT",
		html: `<div>{{ doc.name }}</div>
{% set loc = doc.nozom_delivery_location_link_snapshot %}
{% if loc and is_safe_location_url(loc) %}
<div class="split-labels"><span class="lbl-left">Delivery Location</span></div>
<div class="qr">{{ get_delivery_location_qr_img(loc) }}</div>
{% endif %}
<div>{{ doc.customer_name }}</div>`,
		css: "",
		print_style: "",
		revision: "r",
		margins: { top: 2, bottom: 2, left: 2, right: 2 },
		compatibility: { ok: true },
	},
	kitchen: {
		name: "POS Kitchen Print",
		html: `<div>{{ doc.name }}</div><div>{{ doc.customer_name }}</div>`,
		css: "",
		print_style: "",
		revision: "k",
		margins: { top: 15, bottom: 15, left: 15, right: 15 },
		compatibility: { ok: true },
	},
	compatibility: { ok: true },
};

const tx = {
	id: "loc-50",
	local_receipt_no: "LOC-20261127-00050",
	status: "QUEUED",
	company: "HTC",
	currency: "AED",
	customer_name: "Walk-in",
	nozom_delivery_location_link_snapshot: LOC,
	items: [{ item_name: "A", qty: 1, rate: 1, amount: 1 }],
	taxes: [],
	payments: [],
	net_total: 1,
	total_taxes_and_charges: 0,
	grand_total: 1,
	rounded_total: 1,
	paid_amount: 1,
	outstanding_amount: 0,
};

const receipt = E.render_html(tx, pkg, { kitchen: false });
const kitchen = E.render_html(tx, pkg, { kitchen: true });
check(
	"14 receipt/kitchen have no provisional banner",
	!receipt.html.includes("Pending Sync") &&
		!receipt.html.includes("nozom-provisional-banner") &&
		!receipt.html.includes("authoritative tax invoice") &&
		!kitchen.html.includes("Pending Sync") &&
		!kitchen.html.includes("nozom-provisional-banner")
);
check(
	"15 local ref remains in normal identity field only",
	receipt.html.includes("LOC-20261127-00050") &&
		receipt.html.includes("Local") &&
		receipt.html.includes("<img alt=\"Delivery Location QR\"") &&
		!receipt.html.includes("&lt;img")
);

check("version 16.10.30", /__version__\s*=\s*"16\.10\.30"/.test(read("__init__.py")));

// Source contracts
const engineSrc = read("public/js/offline/print_engine.js");
const jinjaSrc = read("public/js/offline/print_jinja.js");
check("no provisional_banner function", !engineSrc.includes("function provisional_banner"));
check("jinja requires __nozom_trusted_qr", jinjaSrc.includes("__nozom_trusted_qr") && !jinjaSrc.includes('indexOf("<img ")'));

console.log(`\nStage 50 JS: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

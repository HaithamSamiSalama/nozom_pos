frappe.provide("nozom_pos.offline");

/**
 * Canonical local print engine — same pipeline for online+offline Browser/Windows.
 * Renders authoritative POS Profile Print Format Jinja against an immutable
 * invoice snapshot. Never recalculates financial amounts.
 * Only allowed offline visual diffs: provisional local ref + pending sync notice.
 */
nozom_pos.offline.print_engine = (() => {
	function esc(v) {
		return frappe.utils.escape_html(v == null ? "" : String(v));
	}

	function money_fmt(amount, currency, precision) {
		const n = Number(amount);
		const safe = Number.isFinite(n) ? n : 0;
		const p = precision == null ? 2 : precision;
		try {
			return format_currency(safe, currency);
		} catch (e) {
			return safe.toFixed(p);
		}
	}

	/**
	 * Convert offline created_at / posting fields to site-local date+time strings.
	 * Never substitutes print-time or sync-time for the original transaction time.
	 */
	function local_posting_parts(tx, package_prepared) {
		const tz = cstr(package_prepared?.timezone || "UTC");
		const raw =
			tx.posting_date && tx.posting_time
				? `${tx.posting_date}T${tx.posting_time}`
				: tx.created_at || tx.queued_at || null;
		if (!raw) return { date: "", time: "", display: "" };

		let dt = null;
		try {
			if (tx.posting_date && tx.posting_time && !String(raw).includes("Z") && !String(raw).includes("+")) {
				return {
					date: cstr(tx.posting_date),
					time: cstr(tx.posting_time).slice(0, 8),
					display: `${cstr(tx.posting_date)} ${cstr(tx.posting_time).slice(0, 8)}`,
				};
			}
			dt = new Date(raw);
			if (Number.isNaN(dt.getTime())) return { date: "", time: "", display: "" };
		} catch (e) {
			return { date: "", time: "", display: "" };
		}

		try {
			const date_fmt = new Intl.DateTimeFormat("en-CA", {
				timeZone: tz,
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
			});
			const time_fmt = new Intl.DateTimeFormat("en-GB", {
				timeZone: tz,
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hour12: false,
			});
			const date = date_fmt.format(dt);
			const time = time_fmt.format(dt);
			return { date, time, display: `${date} ${time}` };
		} catch (e) {
			return {
				date: dt.toISOString().slice(0, 10),
				time: dt.toISOString().slice(11, 19),
				display: dt.toISOString(),
			};
		}
	}

	function row_wrapper(row, currency, precision) {
		const amount =
			row.amount != null && row.amount !== ""
				? flt(row.amount)
				: flt(row.qty) * flt(row.rate);
		return {
			item_code: cstr(row.item_code || ""),
			item_name: cstr(row.item_name || row.item_code || ""),
			qty: row.qty,
			rate: row.rate,
			price_list_rate: row.price_list_rate,
			amount,
			discount_percentage: row.discount_percentage,
			discount_amount: row.discount_amount,
			notes: cstr(row.notes || ""),
			serial_no: cstr(row.serial_no || ""),
			uom: cstr(row.uom || ""),
			get_formatted(field) {
				if (field === "amount" || field === "rate" || field === "discount_amount") {
					return money_fmt(this[field], currency, precision);
				}
				return esc(this[field]);
			},
		};
	}

	function tax_wrapper(t, currency, precision) {
		const tax_amount =
			t.tax_amount_after_discount_amount != null
				? flt(t.tax_amount_after_discount_amount)
				: flt(t.tax_amount);
		return {
			account_head: cstr(t.account_head || ""),
			charge_type: cstr(t.charge_type || ""),
			rate: t.rate,
			tax_amount,
			included_in_print_rate: cint(t.included_in_print_rate),
			get_formatted(field) {
				if (field === "tax_amount") return money_fmt(this.tax_amount, currency, precision);
				return esc(this[field]);
			},
		};
	}

	function payment_wrapper(p, currency, precision) {
		return {
			mode_of_payment: cstr(p.mode_of_payment || ""),
			amount: p.amount,
			account: cstr(p.account || ""),
			type: cstr(p.type || ""),
			get_formatted(field) {
				if (field === "amount") return money_fmt(this.amount, currency, precision);
				return esc(this[field]);
			},
		};
	}

	/**
	 * Normalize a Frappe POS Invoice doc (client) into the immutable tx shape.
	 */
	function doc_to_tx(doc) {
		if (!doc) return null;
		if (doc.local_uuid || doc.local_receipt_no || doc.items && doc.status && !doc.doctype) {
			// Already a local tx snapshot
			return doc;
		}
		return {
			server_name: doc.name,
			server_doctype: doc.doctype || "POS Invoice",
			invoice_doctype: doc.doctype || "POS Invoice",
			status: "SYNCED",
			company: doc.company,
			pos_profile: doc.pos_profile,
			customer: doc.customer,
			customer_name: doc.customer_name,
			tax_id: doc.tax_id,
			user: doc.owner,
			owner: doc.owner,
			nozom_order_number: doc.nozom_order_number,
			posting_date: cstr(doc.posting_date || ""),
			posting_time: cstr(doc.posting_time || ""),
			currency: doc.currency,
			net_total: doc.net_total,
			total_taxes_and_charges: doc.total_taxes_and_charges,
			grand_total: doc.grand_total,
			rounded_total: doc.rounded_total,
			discount_amount: doc.discount_amount,
			additional_discount_percentage: doc.additional_discount_percentage,
			paid_amount: doc.paid_amount,
			change_amount: doc.change_amount,
			outstanding_amount: doc.outstanding_amount,
			order_notes: doc.order_notes,
			address_display: doc.address_display,
			shipping_address: doc.shipping_address,
			nozom_address_title_snapshot: doc.nozom_address_title_snapshot,
			nozom_recipient_name_snapshot: doc.nozom_recipient_name_snapshot,
			nozom_customer_phone_snapshot: doc.nozom_customer_phone_snapshot,
			contact_mobile: doc.contact_mobile,
			nozom_delivery_location_link_snapshot: doc.nozom_delivery_location_link_snapshot,
			is_return: cint(doc.is_return),
			letter_head: doc.letter_head,
			items: (doc.items || []).map((r) => ({ ...r })),
			taxes: (doc.taxes || []).map((t) => ({ ...t })),
			payments: (doc.payments || []).map((p) => ({ ...p })),
		};
	}

	function build_doc_context(tx, pkg, { kitchen = false } = {}) {
		const prepared = pkg.prepared || {};
		const currency = cstr(tx.currency || prepared.currency || "");
		const precision =
			prepared.currency_precision == null ? 2 : cint(prepared.currency_precision);
		const posting = local_posting_parts(tx, prepared);
		const synced = Boolean(tx.server_name) && (tx.status === "SYNCED" || !tx.local_uuid);
		// Online synced docs from doc_to_tx have status SYNCED; offline provisional lack server_name.
		const is_synced = Boolean(tx.server_name) && tx.status !== "QUEUED" && tx.status !== "FAILED";
		const local_ref = cstr(tx.local_receipt_no || tx.local_uuid || tx.id || "");
		const invoice_name = is_synced
			? cstr(tx.server_name)
			: local_ref
			  ? `${__("Local")}: ${local_ref}`
			  : __("Provisional");

		const doc = {
			name: invoice_name,
			doctype: cstr(tx.invoice_doctype || tx.server_doctype || "POS Invoice"),
			company: cstr(tx.company || prepared.company_name || ""),
			pos_profile: cstr(tx.pos_profile || pkg.scope?.pos_profile || ""),
			customer: cstr(tx.customer || ""),
			customer_name: cstr(tx.customer_name || tx.customer || ""),
			tax_id: cstr(tx.tax_id || ""),
			owner: cstr(tx.user || tx.owner || frappe.session?.user || ""),
			nozom_order_number: cstr(tx.nozom_order_number || ""),
			posting_date: posting.date,
			posting_time: posting.time,
			currency,
			net_total: tx.net_total,
			total_taxes_and_charges: tx.total_taxes_and_charges,
			grand_total: tx.grand_total,
			rounded_total: tx.rounded_total,
			discount_amount: tx.discount_amount,
			additional_discount_percentage: tx.additional_discount_percentage,
			paid_amount: tx.paid_amount,
			change_amount: tx.change_amount,
			outstanding_amount: tx.outstanding_amount,
			order_notes: cstr(tx.order_notes || ""),
			address_display: cstr(tx.address_display || ""),
			shipping_address: cstr(tx.shipping_address || ""),
			nozom_address_title_snapshot: cstr(tx.nozom_address_title_snapshot || ""),
			nozom_recipient_name_snapshot: cstr(tx.nozom_recipient_name_snapshot || ""),
			nozom_customer_phone_snapshot: cstr(
				tx.nozom_customer_phone_snapshot || tx.contact_mobile || ""
			),
			contact_mobile: cstr(tx.contact_mobile || tx.nozom_customer_phone_snapshot || ""),
			nozom_delivery_location_link_snapshot: cstr(
				tx.nozom_delivery_location_link_snapshot || ""
			),
			is_return: cint(tx.is_return),
			_nozom_provisional: !is_synced,
			_nozom_local_ref: local_ref,
			_nozom_pending_sync: !is_synced,
			items: (tx.items || []).map((r) => row_wrapper(r, currency, precision)),
			taxes: (tx.taxes || []).map((t) => tax_wrapper(t, currency, precision)),
			payments: (tx.payments || []).map((p) => payment_wrapper(p, currency, precision)),
			get_formatted(field) {
				const money_fields = new Set([
					"net_total",
					"total_taxes_and_charges",
					"grand_total",
					"rounded_total",
					"discount_amount",
					"paid_amount",
					"change_amount",
					"outstanding_amount",
				]);
				if (money_fields.has(field)) {
					return money_fmt(this[field], currency, precision);
				}
				if (field === "posting_date") return this.posting_date;
				if (field === "posting_time") return this.posting_time;
				return esc(this[field]);
			},
		};

		return { doc, currency, precision, posting, synced: is_synced, local_ref };
	}

	function build_helpers(pkg, doc_ctx) {
		const prepared = pkg.prepared || {};
		const { currency, precision, doc } = doc_ctx;

		return {
			get_pos_profile_print_logo() {
				return prepared.print_logo_data_uri || "";
			},
			get_pos_profile_print_logo_max_height() {
				return prepared.print_logo_max_height || "55px";
			},
			get_company_tax_id() {
				return prepared.company_tax_id || "";
			},
			get_cashier_name() {
				return prepared.cashier_display_name || "";
			},
			format_address_plain(address_html, joiner) {
				return (
					nozom_pos.address_format?.plain_text?.(address_html || "", joiner || "\n") ||
					cstr(address_html || "")
						.replace(/<br\s*\/?>/gi, joiner || "\n")
						.replace(/<[^>]+>/g, "")
				);
			},
			payment_status_key(d) {
				const target = d || doc;
				const paid = flt(target.paid_amount);
				const outstanding = flt(target.outstanding_amount);
				if (cint(target.is_return)) return "Return";
				if (outstanding <= 0.0001) return "Fully Paid";
				if (paid <= 0.0001) return "Unpaid";
				return "Partially Paid";
			},
			get_receipt_remaining_formatted(d) {
				const target = d || doc;
				const rem = flt(target.outstanding_amount);
				if (rem > 0.0001) return money_fmt(rem, currency, precision);
				return money_fmt(0, currency, precision);
			},
			is_safe_location_url(url) {
				if (nozom_pos.offline.qr?.is_safe_url) {
					return Boolean(nozom_pos.offline.qr.is_safe_url(url));
				}
				const v = cstr(url || "").trim().toLowerCase();
				return (
					(v.startsWith("http://") || v.startsWith("https://")) &&
					!v.startsWith("javascript:") &&
					!v.startsWith("data:")
				);
			},
			get_delivery_location_qr_img(url) {
				// Trusted QR marker only — print_jinja will not unescape arbitrary strings.
				if (nozom_pos.offline.qr?.trusted_print_html) {
					return nozom_pos.offline.qr.trusted_print_html(url) || "";
				}
				const safe = nozom_pos.offline.qr?.sanitize?.(url) || "";
				if (!safe) return "";
				const html = nozom_pos.offline.qr?.img_html?.(safe) || "";
				if (!html) return "";
				return { __safe: true, __nozom_trusted_qr: true, html };
			},
			get_delivery_location_qr_svg(url) {
				return this.get_delivery_location_qr_img(url);
			},
		};
	}

	function compose_document_html(fmt, body, pkg, doc_ctx, { kitchen = false } = {}) {
		const prepared = pkg.prepared || {};
		const margins = fmt.margins || {};
		const fmt_css = cstr(fmt.css || "");
		const print_style = cstr(fmt.print_style || "");
		// Stage 50: no provisional top banner on receipt/kitchen. Local ref stays in
		// the normal template identity field (doc.name) when unsynced — not as a banner.
		const title = kitchen ? __("Kitchen") : __("Receipt");
		const dir = cstr(prepared.layout_direction || "ltr");
		const lang = cstr(prepared.language || pkg.scope?.language || "en");
		const letterhead =
			!kitchen && prepared.letterhead_html
				? `<div class="letter-head">${prepared.letterhead_html}</div>`
				: "";
		const letter_footer =
			!kitchen && prepared.letterhead_footer
				? `<div class="letter-head-footer">${prepared.letterhead_footer}</div>`
				: "";

		// Match printview shell: print_style + format CSS + page margins + direction.
		return {
			title,
			html: `<!DOCTYPE html><html lang="${esc(lang)}" dir="${esc(dir)}"><head><meta charset="utf-8"><title>${esc(
				title
			)}</title>
				<style id="nozom-printview-style">
					${print_style}
				</style>
				<style id="nozom-print-format-css">
					${fmt_css}
					html,body{margin:0;padding:0}
					.print-format{box-sizing:border-box;padding:${margins.top || 2}mm ${margins.right || 2}mm ${
				margins.bottom || 2
			}mm ${margins.left || 2}mm}
					.letter-head,.print-heading{/* format CSS may hide */}
				</style>
			</head><body>
				<div class="print-format">
					${letterhead}
					${body}
					${letter_footer}
				</div>
			</body></html>`,
			synced: doc_ctx.synced,
			local_ref: doc_ctx.local_ref,
			print_format: fmt.name,
			role: kitchen ? "kitchen" : "receipt",
		};
	}


	function render_draft_order(tx, pkg) {
		if (!tx?._nozom_draft_print || tx.docstatus !== 0) {
			throw new Error("Invalid draft print snapshot.");
		}

		const p = pkg.prepared || {};
		const currency = tx.currency || p.currency || "";
		const ar = String(p.language || "").startsWith("ar");
		const label = (a, b) => ar ? a : b;
		const money = value => esc(
			money_fmt(value, currency, p.currency_precision)
		);

		const total =
			flt(tx.rounded_total) || flt(tx.grand_total);

		const ref = tx.server_name || tx.local_receipt_no || "";

		const posting = local_posting_parts(tx, p);

		const row = (name, value) =>
			`<div class="total-row">
				<span>${esc(name)}</span>
				<strong dir="ltr">${value}</strong>
			</div>`;

		const textline = (name, value) => value
			? `<div><b>${esc(name)}:</b> ${esc(value)}</div>`
			: "";

		const items = (tx.items || []).map(item => `
			<tr>
				<td>
					<strong>${esc(item.item_name || item.item_code)}</strong>
					<div class="small">${esc(item.item_code || "")}</div>

					${item.notes ? `<div>${esc(item.notes)}</div>` : ""}

					${flt(item.discount_percentage)
						? `<div class="small">${label("خصم", "Discount")}: ${
							esc(item.discount_percentage)
						}%</div>`
						: ""}
				</td>

				<td>${esc(item.qty)}<div class="small">${
					esc(item.uom || "")
				}</div></td>

				<td dir="ltr">${money(item.rate)}</td>

				<td dir="ltr">${money(
					item.amount != null
						? item.amount
						: flt(item.qty) * flt(item.rate)
				)}</td>
			</tr>
		`).join("");

		const taxes = (tx.taxes || []).map(t =>
			row(
				`${t.description || t.account_head || "VAT"}${
					t.rate != null ? " (" + t.rate + "%)" : ""
				}`,
				money(
					t.tax_amount_after_discount_amount ??
					t.tax_amount
				)
			)
		).join("");

		const address = String(
			tx.address_display || tx.shipping_address || ""
		).replace(/<br\s*\/?>/gi, "\n")
		 .replace(/<[^>]+>/g, "");

		const logo = String(p.print_logo_data_uri || "");

		const logo_html = /^data:image\/(png|jpeg|gif|webp);base64,/i
			.test(logo)
			? `<img class="logo" src="${esc(logo)}">`
			: "";

		return {
			title: "ORDER",
			role: "draft_order",
			print_format: "NOZOM Draft Order",
			html: `<!DOCTYPE html>
			<html lang="${ar ? "ar" : "en"}"
				dir="${ar ? "rtl" : "ltr"}">
			<head>
				<meta charset="UTF-8">
				<title>ORDER — DRAFT</title>
				<style>
					@page { margin: 3mm; }
					body {
						font-family: Arial, Tahoma, sans-serif;
						font-size: 12px;
						color: #000000;
						max-width: 76mm;
						margin: 0 auto;
						padding: 2mm;
					}
					h1,h2,p { margin: 5px 0; }
					.center { text-align: center; }
					.logo { max-width: 90%; max-height: 60px; }
					.draft {
						border: 2px solid #000000;
						font-size: 20px;
						font-weight: bold;
						padding: 7px;
						margin: 10px 0;
					}
					hr { border: 0; border-top: 1px dashed #000000; }
					table { width: 100%; border-collapse: collapse; }
					td,th {
						padding: 5px 2px;
						border-bottom: 1px solid #000000;
						text-align: center;
					}
					td:first-child {
						text-align: start;
					}
					.small { font-size: 10px; }
					.total-row {
						display: flex;
						justify-content: space-between;
						gap: 8px;
						padding: 3px 0;
					}
					.grand {
						font-size: 15px;
						border-top: 1px solid #000000;
						border-bottom: 1px solid #000000;
					}
					.address { white-space: pre-line; }

/* NOZOM_PURE_BLACK_PRINT_V1 */

body {
    color: #000000 !important;
    background-color: #ffffff !important;
    opacity: 1 !important;
}

body *:not(img):not(svg):not(svg *) {
    color: #000000 !important;
    -webkit-text-fill-color: #000000 !important;
    border-color: #000000 !important;
    opacity: 1 !important;
    text-shadow: none !important;
}

@media print {
    body {
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
    }
}
				</style>
			</head>
			<body>

				<div class="center">
					${logo_html}
					<h2>${esc(tx.company || p.company_name)}</h2>

					${textline("TRN", p.company_tax_id)}

					<h1>${label("طلب", "ORDER")}</h1>

					<div class="draft">DRAFT — مسودة</div>

					<strong dir="ltr">${esc(ref)}</strong>

					<p>${esc(posting.display)}</p>
				</div>

				<hr>

				${textline(label("رقم الطلب", "Order No."),
					tx.nozom_order_number)}

				${textline(label("العميل", "Customer"),
					tx.customer_name || tx.customer)}

				${textline(label("الرقم الضريبي للعميل", "Customer TRN"),
					tx.tax_id)}

				${textline(label("الكاشير", "Cashier"),
					p.cashier_display_name || tx.owner)}

				${textline(label("الهاتف", "Phone"),
					tx.nozom_customer_phone_snapshot || tx.contact_mobile)}

				<div class="address">${esc(address)}</div>

				<hr>

				<table>
					<thead>
						<tr>
							<th>${label("الصنف", "Item")}</th>
							<th>${label("الكمية", "Qty")}</th>
							<th>${label("السعر", "Rate")}</th>
							<th>${label("المبلغ", "Amount")}</th>
						</tr>
					</thead>
					<tbody>${items}</tbody>
				</table>

				<hr>

				${row(label("الصافي", "Net Total"), money(tx.net_total))}

				${flt(tx.discount_amount)
					? row(label("الخصم", "Discount"), money(tx.discount_amount))
					: ""}

				${taxes}

				<div class="grand">
					${row(label("الإجمالي", "Grand Total"), money(total))}
				</div>

				${row(label("المدفوع", "Paid"), money(0))}

				${row(label("المتبقي", "Outstanding"), money(total))}

				<hr>

				${textline(label("الملاحظات", "Order Notes"), tx.order_notes)}

				<div class="center draft">
					${label("غير مسدد", "UNPAID")}
				</div>

			</body>
			</html>`,
		};
	}

	function render_html(tx, pkg, { kitchen = false } = {}) {
		if (!pkg) {
			const err = new Error(__("Print package is not ready."));
			err.nozom_code = "PRINT_PACKAGE_MISSING";
			throw err;
		}
		const fmt = kitchen ? pkg.kitchen : pkg.receipt;
		if (kitchen && (fmt?.available === false || !fmt?.html)) {
			const err = new Error(__("Kitchen print format is missing or incompatible."));
			err.nozom_code = fmt?.compatibility?.error_code || "KITCHEN_FORMAT_MISSING";
			err.details = fmt?.compatibility || null;
			throw err;
		}
		if (!fmt?.html) {
			const err = new Error(__("Print format template missing."));
			err.nozom_code = "PRINT_FORMAT_MISSING";
			throw err;
		}
		if (fmt.compatibility && fmt.compatibility.ok === false) {
			const err = new Error(
				kitchen
					? __("Kitchen print format cannot be rendered.")
					: __("This print format cannot be rendered offline (unsupported Jinja).")
			);
			err.nozom_code = fmt.compatibility.error_code || "OFFLINE_PRINT_FORMAT_UNSUPPORTED";
			err.details = fmt.compatibility;
			throw err;
		}

		const doc_ctx = build_doc_context(tx, pkg, { kitchen });
		const helpers = build_helpers(pkg, doc_ctx);
		const context = {
			doc: doc_ctx.doc,
			prepared: pkg.prepared,
		};

		let body;
		try {
			body = nozom_pos.offline.print_jinja.render(fmt.html, context, helpers);
		} catch (e) {
			if (e.nozom_code === "OFFLINE_PRINT_FORMAT_UNSUPPORTED") throw e;
			const err = new Error(e.message || String(e));
			err.nozom_code = e.nozom_code || "OFFLINE_PRINT_FORMAT_UNSUPPORTED";
			throw err;
		}

		return compose_document_html(fmt, body, pkg, doc_ctx, { kitchen });
	}

	/**
	 * Validate that a package can actually render receipt + kitchen with assets.
	 * Used for print readiness — kitchen alone is not acceptance.
	 */
	function validate_render(pkg) {
		const sample = {
			server_name: "VALIDATE-SAMPLE",
			status: "SYNCED",
			company: pkg.prepared?.company_name || "Company",
			pos_profile: pkg.scope?.pos_profile || "",
			customer_name: "Walk-in",
			posting_date: "2026-01-15",
			posting_time: "12:00:00",
			currency: pkg.prepared?.currency || "AED",
			net_total: 10,
			total_taxes_and_charges: 0.5,
			grand_total: 10.5,
			rounded_total: 10.5,
			paid_amount: 10.5,
			change_amount: 0,
			outstanding_amount: 0,
			address_display: "Line A<br>Line B",
			shipping_address: "",
			items: [
				{
					item_code: "X",
					item_name: "Sample",
					qty: 1,
					rate: 10,
					price_list_rate: 10,
					amount: 10,
				},
			],
			taxes: [{ account_head: "VAT", rate: 5, tax_amount: 0.5 }],
			payments: [{ mode_of_payment: "Cash", amount: 10.5 }],
		};
		const results = { ok: true, receipt: null, kitchen: null, errors: [] };
		try {
			results.receipt = render_html(sample, pkg, { kitchen: false });
			if (!results.receipt?.html || results.receipt.html.length < 50) {
				results.ok = false;
				results.errors.push("receipt_render_empty");
			}
		} catch (e) {
			results.ok = false;
			results.errors.push("receipt:" + (e.nozom_code || e.message || e));
		}
		const kitchen_available = Boolean(pkg.kitchen?.html) && pkg.kitchen?.available !== false;
		if (kitchen_available) {
			try {
				results.kitchen = render_html(sample, pkg, { kitchen: true });
				if (!results.kitchen?.html || results.kitchen.html.length < 20) {
					results.errors.push("kitchen_render_empty");
				}
			} catch (e) {
				results.errors.push("kitchen:" + (e.nozom_code || e.message || e));
			}
		} else {
			results.kitchen = null;
			results.errors.push("kitchen:KITCHEN_FORMAT_UNAVAILABLE");
		}
		if (Array.isArray(pkg.asset_errors) && pkg.asset_errors.length) {
			results.ok = false;
			results.errors.push("asset_errors");
		}
		// Asset check: if package declares a logo URL, data URI must be present.
		if (pkg.prepared?.print_logo_url && !pkg.prepared?.print_logo_data_uri) {
			results.ok = false;
			results.errors.push("logo_missing_data_uri");
		}
		// No remote http(s) asset refs in rendered body (data: and preserved Jinja attrs OK).
		for (const role of ["receipt", "kitchen"]) {
			const html = results[role]?.html || "";
			if (/src\s*=\s*["']https?:\/\//i.test(html)) {
				results.ok = false;
				results.errors.push(role + "_remote_asset");
			}
		}
		// Receipt readiness is independent of optional kitchen printing.
		results.ok = Boolean(results.receipt?.html) && results.receipt.html.length >= 50 && !results.errors.includes("receipt_render_empty") && !results.errors.some((e) => String(e).startsWith("receipt:")) && !results.errors.includes("asset_errors") && !results.errors.includes("logo_missing_data_uri") && !results.errors.includes("receipt_remote_asset");
		results.error_code = results.ok ? null : "PRINT_PACKAGE_NOT_READY";
		return results;
	}

	async function wait_for_assets(win) {
		if (!win?.document) return;
		const imgs = Array.from(win.document.images || []);
		await Promise.all(
			imgs.map(
				(img) =>
					new Promise((resolve) => {
						if (img.complete) return resolve();
						img.onload = () => resolve();
						img.onerror = () => resolve();
						setTimeout(resolve, 2000);
					})
			)
		);
		try {
			if (win.document.fonts?.ready) {
				await Promise.race([
					win.document.fonts.ready,
					new Promise((r) => setTimeout(r, 1500)),
				]);
			}
		} catch (e) {
			/* ignore */
		}
	}

	async function open_print_window(rendered) {
		const w = window.open("", "_blank", "width=420,height=720");
		if (!w) {
			frappe.msgprint(__("Please allow pop-ups to print."));
			return { ok: false, reason: "popup_blocked", dialog_opened: false, printed: false };
		}
		w.document.open();
		w.document.write(rendered.html);
		w.document.close();
		await wait_for_assets(w);
		try {
			w.focus();
			w.print();
		} catch (e) {
			return {
				ok: false,
				reason: String(e.message || e),
				dialog_opened: true,
				printed: false,
			};
		}
		return {
			ok: true,
			dialog_opened: true,
			printed: false,
			physical_output_claimed: false,
			print_format: rendered.print_format,
			role: rendered.role,
		};
	}

	function current_scope(controller, tx) {
		return {
			site: frappe.boot?.sitename || window.location?.hostname || "",
			user: frappe.session?.user || "",
			company: controller?.company || tx?.company || "",
			pos_profile: controller?.pos_profile || tx?.pos_profile || "",
			invoice_doctype: tx?.invoice_doctype || tx?.server_doctype || "POS Invoice",
			language: (frappe.boot?.lang || "en").toLowerCase().startsWith("ar") ? "ar" : "en",
		};
	}

	async function print_snapshot(tx, { kitchen = false, scope = null } = {}) {
		const controller = window.cur_pos;
		const pkg_scope = scope || current_scope(controller, tx);
		// Never download templates during print. Never fall back across languages.
		const pkg = await nozom_pos.offline.print_cache.get_package(pkg_scope);
		if (!pkg) {
			const err = new Error(__("Print package is not ready for this POS Profile and language."));
			err.nozom_code = "PRINT_PACKAGE_MISSING";
			throw err;
		}
		const rendered = render_html(tx, pkg, { kitchen });
		return open_print_window(rendered);
	}

	return {
		local_posting_parts,
		build_doc_context,
		doc_to_tx,
		render_html,
		render_draft_order,
		validate_render,
		print_snapshot,
		open_print_window,
		wait_for_assets,
		money_fmt,
		current_scope,
	};
})();

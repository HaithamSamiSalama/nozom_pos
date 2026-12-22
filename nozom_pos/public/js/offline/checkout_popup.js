frappe.provide("nozom_pos");

/**
 * Touch-optimized checkout popup for current cart payment + success actions.
 * Shared by Checkout and Continue Payment (collect).
 * Cash overpayment: Applied = min(received, outstanding); change is display-only.
 * Continue Payment posts applied amounts only — never accounts cash change.
 */
nozom_pos.checkout_popup = (() => {
	let dialog = null;
	let state = null;
	let controller = null;
	let processing = false;

	const DENOMS = [20, 50, 100, 200, 500, 1000];

	function precision_for() {
		const from_defaults =
			cint(frappe.defaults?.get_default?.("currency_precision")) ||
			cint(frappe.sys_defaults?.currency_precision) ||
			cint(frappe.boot?.sysdefaults?.currency_precision);
		if (from_defaults) return from_defaults;
		try {
			const info = get_number_format_info(frappe.sys_defaults?.number_format || "#,###.##");
			return cint(info?.precision) || 2;
		} catch (e) {
			return 2;
		}
	}

	function invoice_total(doc) {
		return erpnext.PointOfSale.get_invoice_total
			? erpnext.PointOfSale.get_invoice_total(doc)
			: flt(doc.rounded_total) || flt(doc.grand_total);
	}

	/**
	 * Stamp POS Profile rounding preference and clear stale rounded_total.
	 * POS Invoice has no disable_rounded_total DocField, so stock client taxes
	 * may leave rounded_total=±53 for grand_total=±52.60.
	 */
	function align_doc_rounding(doc, settings) {
		if (erpnext.PointOfSale?.apply_rounding_preference) {
			erpnext.PointOfSale.apply_rounding_preference(doc, settings);
			return;
		}
		if (settings?.disable_rounded_total != null) {
			doc.disable_rounded_total = cint(settings.disable_rounded_total);
		}
		if (cint(doc.disable_rounded_total)) {
			doc.rounded_total = 0;
			doc.base_rounded_total = 0;
			doc.rounding_adjustment = 0;
			doc.base_rounding_adjustment = 0;
		}
	}

	/** Keep paid_amount / base_paid_amount in lockstep with payment child rows. */
	function sync_paid_amount_from_payments(frm, precision) {
		if (!frm?.doc) return 0;
		const p = precision != null ? precision : 2;
		const rate = flt(frm.doc.conversion_rate) || 1;
		let paid = 0;
		let base_paid = 0;
		(frm.doc.payments || []).forEach((row) => {
			const amount = flt(row.amount, p);
			row.amount = amount;
			row.base_amount = flt(amount * rate, p);
			paid += amount;
			base_paid += row.base_amount;
		});
		frm.doc.paid_amount = flt(paid, p);
		frm.doc.base_paid_amount = flt(base_paid, p);
		return frm.doc.paid_amount;
	}

	function fmt(amount, currency) {
		return format_currency(flt(amount), currency);
	}

	function notify(message, indicator = "orange") {
		if (window.nozom_pos?.notify) {
			nozom_pos.notify(message, indicator);
		} else {
			frappe.show_alert({ message, indicator });
		}
	}

	function is_cash_row(row) {
		if (!row) return false;
		if (row.type === "Cash") return true;
		const name = String(row.mode_of_payment || "");
		return /cash|نقد/i.test(name);
	}

	function build_state(frm) {
		const doc = frm.doc;
		const precision = precision_for();
		const total = flt(invoice_total(doc), precision);
		const paid_already = 0;
		const outstanding = flt(total - paid_already, precision);
		const modes = (doc.payments || [])
			.filter((p) => p.mode_of_payment)
			.map((p) => ({
				mode_of_payment: p.mode_of_payment,
				amount: 0,
				row_name: p.name,
				doctype: p.doctype,
				type: p.type || "",
				account: cstr(p.account || "").trim(),
				default: cint(p.default),
			}));

		return {
			mode: "checkout",
			frm,
			doc,
			precision,
			currency: doc.currency,
			total,
			paid_already,
			outstanding,
			is_return: cint(doc.is_return) === 1 ? 1 : 0,
			modes,
			selected_mode: modes[0]?.mode_of_payment || null,
			buffer: "",
			phase: "pay",
			result: null,
			completed: false,
			tendered: 0,
			applied: 0,
			change: 0,
			invoice: null,
			order_summary: null,
			allow_change: true,
		};
	}

	function build_collect_state({ invoice, modes, invoice_total, outstanding_amount, paid_amount, currency, order_summary }) {
		const precision = precision_for();
		const mode_rows = (modes || []).map((m) => {
			const name = typeof m === "string" ? m : m.mode_of_payment;
			const source = typeof m === "object" && m ? m : {};
			return {
				mode_of_payment: name,
				account: cstr(source.account || "").trim(),
				amount: 0,
				type: source.type || "",
				default: cint(source.default),
			};
		});

		return {
			mode: "collect",
			frm: null,
			doc: invoice,
			precision,
			currency: currency || invoice.currency,
			total: flt(invoice_total, precision),
			paid_already: flt(paid_amount, precision),
			outstanding: flt(outstanding_amount, precision),
			is_return: cint(invoice?.is_return) === 1 ? 1 : 0,
			modes: mode_rows,
			selected_mode: mode_rows[0]?.mode_of_payment || null,
			buffer: "",
			phase: "pay",
			result: null,
			completed: false,
			tendered: 0,
			applied: 0,
			change: 0,
			invoice,
			order_summary: order_summary || null,
			prior_consolidated: false,
			// Cash overpay allowed — applied amount is capped; change is display-only
			allow_change: true,
			cash_received: 0,
		};
	}

	function selected_row(st) {
		return st.modes.find((m) => m.mode_of_payment === st.selected_mode);
	}

	function default_mode_row(st) {
		return (st.modes || []).find((row) => cint(row.default) === 1) || st.modes[0] || null;
	}

	function amounts_match(st, left, right) {
		return Math.abs(flt(left, st.precision) - flt(right, st.precision)) <= 0.0000001;
	}

	function is_return_state(st) {
		return cint(st?.is_return) === 1 || cint(st?.doc?.is_return) === 1;
	}

	function signed_outstanding(st) {
		const raw = flt(st.outstanding, st.precision);
		if (!is_return_state(st) || raw <= 0) return raw;
		return flt(-raw, st.precision);
	}

	function has_payment_amount(amount) {
		return Math.abs(flt(amount)) > 0.0000001;
	}

	function normalize_payment_amount(st, value) {
		const number = flt(value, st.precision);
		if (!has_payment_amount(number)) return 0;
		if (!is_return_state(st)) return number < 0 ? 0 : number;
		return flt(-Math.abs(number), st.precision);
	}

	function payment_room(st, row) {
		const others = flt(
			st.modes
				.filter((m) => m.mode_of_payment !== row.mode_of_payment)
				.reduce((sum, m) => sum + flt(m.amount), 0),
			st.precision
		);
		const room = flt(signed_outstanding(st) - others, st.precision);
		if (is_return_state(st)) return room > 0 ? 0 : room;
		return flt(Math.max(room, 0), st.precision);
	}

	function clamp_payment_amount(st, row, value) {
		value = normalize_payment_amount(st, value);
		if (is_cash_row(row) && !is_return_state(st)) return value;
		const room = payment_room(st, row);
		if (is_return_state(st)) return value < room ? room : value;
		return value > room ? room : value;
	}

	function assign_opening_payment(st) {
		const chosen = default_mode_row(st);
		(st.modes || []).forEach((row) => {
			row.amount = 0;
		});
		if (!chosen) {
			st.selected_mode = null;
			return;
		}
		st.selected_mode = chosen.mode_of_payment;
		chosen.amount = flt(signed_outstanding(st), st.precision);
	}

	function return_requires_refund(st) {
		if (!is_return_state(st)) return false;
		return Math.abs(flt(signed_outstanding(st), st.precision)) > 0.0000001;
	}

	function ensure_mode_row(st, source) {
		const name = cstr(source?.mode_of_payment || "").trim();
		if (!name) return null;
		let row = (st.modes || []).find((m) => m.mode_of_payment === name);
		if (!row) {
			row = {
				mode_of_payment: name,
				account: cstr(source.account || "").trim(),
				amount: 0,
				type: source.type || "",
				default: cint(source.default),
			};
			st.modes = st.modes || [];
			st.modes.push(row);
		} else {
			if (!row.account && source.account) row.account = cstr(source.account).trim();
			if (!row.type && source.type) row.type = source.type;
		}
		return row;
	}

	/**
	 * Default refund tender from the original invoice payments.
	 * Amounts are negative and capped so the total matches the return due
	 * (partial returns never over-refund).
	 */
	function assign_return_opening_payments(st, source_payments) {
		const due = flt(signed_outstanding(st), st.precision);
		if (due >= -0.0000001) {
			assign_opening_payment(st);
			return;
		}

		const sources = (source_payments || []).filter(
			(p) => p?.mode_of_payment && Math.abs(flt(p.amount)) > 0.0000001
		);
		if (!sources.length) {
			assign_opening_payment(st);
			return;
		}

		(st.modes || []).forEach((row) => {
			row.amount = 0;
		});

		const target = Math.abs(due);
		const original_total = sources.reduce((sum, p) => sum + Math.abs(flt(p.amount)), 0);
		if (original_total <= 0.0000001) {
			assign_opening_payment(st);
			return;
		}

		let allocated = 0;
		sources.forEach((src, idx) => {
			const row = ensure_mode_row(st, src);
			if (!row) return;
			let share;
			if (idx === sources.length - 1) {
				share = flt(target - allocated, st.precision);
			} else {
				share = flt(Math.abs(flt(src.amount)) * (target / original_total), st.precision);
				allocated = flt(allocated + share, st.precision);
			}
			row.amount = flt(-Math.abs(share), st.precision);
		});

		const first = (st.modes || []).find((row) => has_payment_amount(row.amount));
		st.selected_mode = first?.mode_of_payment || default_mode_row(st)?.mode_of_payment || null;
	}

	function switch_selected_mode(st, next_mode) {
		if (!next_mode || next_mode === st.selected_mode) return;
		const previous = selected_row(st);
		const next = (st.modes || []).find((row) => row.mode_of_payment === next_mode);
		if (!next) return;

		const holders = (st.modes || []).filter((row) => has_payment_amount(row.amount));
		const sole_full_amount =
			previous &&
			holders.length === 1 &&
			holders[0].mode_of_payment === previous.mode_of_payment &&
			amounts_match(st, previous.amount, signed_outstanding(st));

		if (sole_full_amount) {
			next.amount = flt(previous.amount, st.precision);
			previous.amount = 0;
		}

		st.selected_mode = next.mode_of_payment;
		set_buffer_from_selected(st);
		sync_totals(st);
	}

	function tendered_total(st) {
		return flt(
			st.modes.reduce((sum, row) => sum + flt(row.amount), 0),
			st.precision
		);
	}

	function cash_tendered(st) {
		return flt(
			st.modes.filter(is_cash_row).reduce((sum, row) => sum + flt(row.amount), 0),
			st.precision
		);
	}

	function non_cash_tendered(st) {
		return flt(tendered_total(st) - cash_tendered(st), st.precision);
	}

	function applied_payment(st) {
		const tendered = tendered_total(st);
		const due = signed_outstanding(st);
		if (is_return_state(st)) {
			if (!has_payment_amount(tendered) || tendered > 0) return 0;
			return tendered < due ? due : tendered;
		}
		return flt(Math.min(tendered, due), st.precision);
	}

	function change_amount(st) {
		if (is_return_state(st) || !st.allow_change) return 0;
		const tendered = tendered_total(st);
		const over = flt(tendered - signed_outstanding(st), st.precision);
		if (over <= 0) return 0;
		// Change only from cash portion
		if (!st.modes.some((m) => is_cash_row(m) && flt(m.amount) > 0)) return 0;
		return flt(Math.min(over, cash_tendered(st)), st.precision);
	}

	function remaining_due(st) {
		const left = flt(signed_outstanding(st) - applied_payment(st), st.precision);
		if (is_return_state(st)) return left > 0 ? 0 : left;
		return flt(Math.max(left, 0), st.precision);
	}

	function has_entered_payment(st) {
		return has_payment_amount(tendered_total(st));
	}

	function sync_totals(st) {
		st.tendered = tendered_total(st);
		st.cash_received = cash_tendered(st);
		st.applied = applied_payment(st);
		st.change = change_amount(st);
	}

	/**
	 * Build payment rows to POST for Continue Payment.
	 * Cash overpayment is reduced to applied cash only — never send change as payment.
	 */
	function payments_for_return(st) {
		const precision = st.precision;
		let remaining = signed_outstanding(st);
		const out = [];

		const push_row = (row) => {
			const amt = flt(row.amount, precision);
			if (amt >= -0.0000001 || remaining >= -0.0000001) return;
			const applied = flt(Math.max(amt, remaining), precision);
			if (applied >= -0.0000001) return;
			out.push({
				mode_of_payment: row.mode_of_payment,
				amount: applied,
				account: cstr(row.account || "").trim(),
				type: row.type || "",
			});
			remaining = flt(remaining - applied, precision);
		};

		(st.modes || []).forEach((row) => {
			if (!is_cash_row(row)) push_row(row);
		});
		(st.modes || []).forEach((row) => {
			if (is_cash_row(row)) push_row(row);
		});
		return out;
	}

	function payments_for_server(st) {
		if (is_return_state(st)) return payments_for_return(st);
		const precision = st.precision;
		let remaining = flt(signed_outstanding(st), precision);
		const out = [];

		// Non-cash first (already capped in UI)
		(st.modes || []).forEach((row) => {
			if (is_cash_row(row)) return;
			const amt = flt(row.amount, precision);
			if (amt <= 0 || remaining <= 0) return;
			const applied = flt(Math.min(amt, remaining), precision);
			out.push({ mode_of_payment: row.mode_of_payment, amount: applied });
			remaining = flt(remaining - applied, precision);
		});

		// Cash applied = min(cash received, remaining outstanding)
		(st.modes || []).forEach((row) => {
			if (!is_cash_row(row)) return;
			const received = flt(row.amount, precision);
			if (received <= 0 || remaining <= 0) return;
			const applied = flt(Math.min(received, remaining), precision);
			if (applied > 0) {
				out.push({ mode_of_payment: row.mode_of_payment, amount: applied });
				remaining = flt(remaining - applied, precision);
			}
		});

		return out;
	}

	function set_buffer_from_selected(st) {
		const row = selected_row(st);
		st.buffer = row && has_payment_amount(row.amount) ? String(Math.abs(flt(row.amount, st.precision))) : "";
	}

	function apply_buffer_to_selected(st) {
		const row = selected_row(st);
		if (!row) return;
		const magnitude = st.buffer === "" || st.buffer === "." ? 0 : flt(st.buffer, st.precision);
		let value = normalize_payment_amount(st, magnitude);
		const capped = clamp_payment_amount(st, row, value);
		if (!amounts_match(st, capped, value)) {
			value = capped;
			st.buffer = value ? String(Math.abs(flt(value, st.precision))) : "";
			if (!is_cash_row(row)) {
				notify(__("Card/Bank payments cannot exceed the remaining amount."), "orange");
			}
		}
		row.amount = value;
		sync_totals(st);
	}

	function set_selected_amount(st, value) {
		const row = selected_row(st);
		if (!row) return;
		value = clamp_payment_amount(st, row, value);
		row.amount = value;
		st.buffer = value ? String(Math.abs(flt(value, st.precision))) : "";
		sync_totals(st);
	}

	function apply_exact_amount(st) {
		const row = selected_row(st);
		if (!row) return;
		set_selected_amount(st, payment_room(st, row));
	}

	function clear_selected_amount(st) {
		const row = selected_row(st);
		if (!row) return;
		st.buffer = "";
		row.amount = 0;
		sync_totals(st);
	}

	function add_to_selected(st, add) {
		const row = selected_row(st);
		if (!row) return;
		const delta = is_return_state(st) ? -Math.abs(flt(add)) : Math.abs(flt(add));
		set_selected_amount(st, flt(row.amount) + delta);
	}

	function panel_html(st) {
		const mode_btns = st.modes
			.map(
				(row) => `
			<button type="button" class="nz-pay-mode ${is_cash_row(row) ? "is-cash" : "is-other"}" data-mode="${frappe.utils.escape_html(
				row.mode_of_payment
			)}">
				<span class="nz-pay-mode__label">${frappe.utils.escape_html(__(row.mode_of_payment))}</span>
				<span class="nz-pay-mode__amount" data-mode-amount="${frappe.utils.escape_html(
					row.mode_of_payment
				)}"></span>
			</button>`
			)
			.join("");

		const denom_btns = DENOMS.map(
			(d) =>
				`<button type="button" class="nz-denom-btn" data-denom="${d}">${d}</button>`
		).join("");

		const keys = [
			["1", "2", "3"],
			["4", "5", "6"],
			["7", "8", "9"],
			["C", "0", "."],
		];
		const keypad = keys
			.map(
				(row) =>
					`<div class="nz-keypad-row">${row
						.map(
							(key) =>
								`<button type="button" class="nz-key ${
									key === "C" ? "is-clear" : ""
								}" data-key="${key}">${key === "C" ? __("C") : key}</button>`
						)
						.join("")}</div>`
			)
			.join("");

		const is_collect = st.mode === "collect";
		const total_label = is_collect ? __("Invoice Total") : __("Total");
		const paid_label = is_collect ? __("Previously Paid") : __("Already Paid");
		const remaining_label = is_collect
			? __("Outstanding After Payment")
			: __("Outstanding After Sale");

		return `
			<div class="nz-checkout-panel" data-mode="${frappe.utils.escape_html(st.mode || "checkout")}">
				<div class="nz-checkout-grid">
					<div class="nz-checkout-left">
						<div class="nz-summary-card">
							<div class="nz-sum-row"><span>${total_label}</span><strong class="nz-total"></strong></div>
							<div class="nz-sum-row"><span>${paid_label}</span><strong class="nz-paid-already"></strong></div>
							<div class="nz-sum-row is-due"><span>${__("Amount Due")}</span><strong class="nz-outstanding"></strong></div>
						</div>

						<div class="nz-block nz-block-modes">
							<div class="nz-label">${__("Payment Methods")}</div>
							<div class="nz-modes">${mode_btns || `<div class="text-muted">${__(
								"No Mode of Payment configured in POS Profile."
							)}</div>`}</div>
						</div>

						<div class="nz-block nz-block-breakdown">
							<div class="nz-label">${__("Selected Payments")}</div>
							<div class="nz-breakdown"></div>
						</div>

						<div class="nz-summary-card nz-live-totals">
							<div class="nz-sum-row"><span>${total_label}</span><strong class="nz-total-live"></strong></div>
							<div class="nz-sum-row nz-row-cash-received"><span>${__("Cash Received")}</span><strong class="nz-cash-received"></strong></div>
							<div class="nz-sum-row"><span>${__("Applied Now")}</span><strong class="nz-applied"></strong></div>
							<div class="nz-sum-row is-change"><span>${__("Change")}</span><strong class="nz-change"></strong></div>
							<div class="nz-sum-row"><span>${remaining_label}</span><strong class="nz-remaining"></strong></div>
						</div>
					</div>

					<div class="nz-checkout-right">
						<div class="nz-amount-display">
							<div class="nz-amount-caption">${__("Cash Received / Amount")}</div>
							<div class="nz-amount-value">0.00</div>
						</div>

						<div class="nz-quick-row">
							<button type="button" class="nz-quick is-exact" data-quick="exact">${__("Exact Amount")}</button>
							<button type="button" class="nz-quick is-clear-amt" data-quick="clear">${__("Clear")}</button>
						</div>

						<div class="nz-denoms-wrap">
							<div class="nz-label">${__("Cash Denominations")}</div>
							<div class="nz-denoms">${denom_btns}</div>
						</div>

						<div class="nz-keypad">${keypad}</div>
					</div>
				</div>

				<div class="nz-checkout-actions" data-action-mode="${is_collect ? "collect" : "checkout"}">
					<button type="button" class="nz-action nz-action-confirm">${__("Confirm Payment")}</button>
					${
						is_collect
							? `<button type="button" class="nz-action nz-action-slot is-invisible" tabindex="-1" aria-hidden="true"></button>
					<button type="button" class="nz-action nz-action-back">${__("Close")}</button>
					<button type="button" class="nz-action nz-action-slot is-invisible" tabindex="-1" aria-hidden="true"></button>`
							: `<button type="button" class="nz-action nz-action-draft">${__("Save Draft")}</button>
					<button type="button" class="nz-action nz-action-back">${__("Back to Order")}</button>
					<button type="button" class="nz-action nz-action-cancel">${__("Cancel Order")}</button>`
					}
				</div>
			</div>
		`;
	}

	function success_html(result) {
		const offline = Boolean(result.offline);
		const name = frappe.utils.escape_html(result.name || result.local_receipt_no || "");
		const currency = result.currency;
		const title = offline ? __("Sale Saved Offline") : __("Payment Successful");
		const pay_status = result.payment_status || (offline ? "Paid" : "");
		const outstanding = flt(result.outstanding_amount);
		const applied = flt(result.applied ?? result.paid_now ?? result.tendered ?? 0);
		const cash_received = flt(result.cash_received ?? 0);
		const change = flt(result.change ?? 0);
		const previously_paid = flt(result.previously_paid ?? result.paid_already ?? 0);
		const change_class = change > 0.0001 ? "is-change is-change-prominent" : "is-change";

		let status_lines = "";
		const resolved_status =
			pay_status ||
			(outstanding <= 0.0001
				? "Paid"
				: applied <= 0.0001 && flt(result.paid_amount) <= 0.0001
				? "Unpaid"
				: "Partially Paid");
		const status_label =
			resolved_status === "Partially Paid"
				? __("Partially Paid")
				: resolved_status === "Unpaid"
				? __("Unpaid")
				: __("Paid");
		status_lines = `<div class="nz-sum-row"><span>${__("Payment Status")}</span><strong>${status_label}</strong></div>`;
		if (offline) {
			status_lines += `<div class="nz-sum-row"><span>${__("Sync")}</span><strong>${__(
				"Pending Sync"
			)}</strong></div>`;
		}

		const subtitle = offline
			? `${__("Local Ref")}: ${name}`
			: `${__("Invoice")}: ${name}`;
		const order_no = cstr(result.nozom_order_number || "").trim();
		const order_no_html = order_no
			? `<div class="nz-sum-row is-order-no"><span>${__("Order Number")}</span><strong>${frappe.utils.escape_html(
					order_no
			  )}</strong></div>`
			: "";

		const can_print_offline = offline && Boolean(result.tx || result.local_receipt_no);
		const can_print_online = Boolean(result.doctype && result.name);
		const receipt_enabled = can_print_offline || can_print_online;
		const kitchen_enabled =
			(can_print_offline && result.has_kitchen !== false) ||
			(can_print_online && result.has_kitchen && result.kitchen_format);

		const print_btns = `
			<button type="button" class="nz-success-btn is-receipt nozom-success-print-receipt" ${
				receipt_enabled ? "" : "disabled"
			}>${__("Print Receipt")}</button>
			<button type="button" class="nz-success-btn is-kitchen nozom-success-print-kitchen" ${
				kitchen_enabled ? "" : "disabled hidden"
			}>${__("Print Kitchen")}</button>
		`;

		const collect_rows = result.collect
			? `<div class="nz-sum-row"><span>${__("Invoice Total")}</span><strong>${fmt(
					result.total,
					currency
			  )}</strong></div>
					<div class="nz-sum-row"><span>${__("Previously Paid")}</span><strong>${fmt(
						previously_paid,
						currency
					)}</strong></div>
					<div class="nz-sum-row"><span>${__("Applied Now")}</span><strong>${fmt(
						applied,
						currency
					)}</strong></div>
					<div class="nz-sum-row"><span>${__("Cash Received")}</span><strong>${fmt(
						cash_received,
						currency
					)}</strong></div>
					<div class="nz-sum-row ${change_class}"><span>${__("Change")}</span><strong>${fmt(
						change,
						currency
					)}</strong></div>
					<div class="nz-sum-row"><span>${__("Outstanding")}</span><strong>${fmt(
						outstanding,
						currency
					)}</strong></div>`
			: `<div class="nz-sum-row"><span>${__("Total")}</span><strong>${fmt(
					result.total,
					currency
			  )}</strong></div>
					<div class="nz-sum-row"><span>${__("Paid Now")}</span><strong>${fmt(
						applied || result.paid_amount || result.tendered,
						currency
					)}</strong></div>
					${
						cash_received > 0.0001
							? `<div class="nz-sum-row"><span>${__("Cash Received")}</span><strong>${fmt(
									cash_received,
									currency
							  )}</strong></div>`
							: ""
					}
					<div class="nz-sum-row ${change_class}"><span>${__("Change")}</span><strong>${fmt(
						change,
						currency
					)}</strong></div>
					${
						outstanding > 0.0001
							? `<div class="nz-sum-row"><span>${__("Outstanding")}</span><strong>${fmt(
									outstanding,
									currency
							  )}</strong></div>`
							: ""
					}`;

		const done_label = result.collect ? __("Done") : __("New Sale");

		const customer = result.customer_name || result.customer || result.tx?.customer_name || result.tx?.customer || "";
		const phone =
			result.nozom_customer_phone_snapshot ||
			result.contact_mobile ||
			result.tx?.nozom_customer_phone_snapshot ||
			result.tx?.contact_mobile ||
			"";
		const addr_title =
			result.nozom_address_title_snapshot || result.tx?.nozom_address_title_snapshot || "";
		const addr_display_raw =
			result.address_display ||
			result.shipping_address ||
			result.tx?.address_display ||
			result.tx?.shipping_address ||
			"";
		const address_html = (() => {
			const html = nozom_pos.address_format?.with_title?.(addr_title, addr_display_raw, {
				as_html: true,
			});
			if (!html) return "";
			return `<div class="nz-sum-row nz-sum-row--address"><span>${__(
				"Delivery Address"
			)}</span><strong class="nozom-address-plain">${html}</strong></div>`;
		})();
		const delivery_rows = `
			${
				customer
					? `<div class="nz-sum-row"><span>${__("Customer")}</span><strong>${frappe.utils.escape_html(
							customer
					  )}</strong></div>`
					: ""
			}
			${
				phone
					? `<div class="nz-sum-row"><span>${__("Phone")}</span><strong dir="ltr">${frappe.utils.escape_html(
							phone
					  )}</strong></div>`
					: ""
			}
			${address_html}`;

		return `
			<div class="nozom-checkout-success">
				<div class="nozom-checkout-success__icon">✓</div>
				<div class="nozom-checkout-success__title">${title}</div>
				<div class="nozom-checkout-success__sub">${subtitle}</div>
				<div class="nz-success-summary">
					${order_no_html}
					${delivery_rows}
					${status_lines}
					${collect_rows}
				</div>
				<div class="nozom-checkout-success__actions">
					${print_btns}
					<button type="button" class="nz-success-btn is-new nozom-success-new-sale">${done_label}</button>
				</div>
			</div>
		`;
	}

	function refresh_ui(dialog, st) {
		const $root = dialog.$wrapper.find(".nz-checkout-panel");
		if (!$root.length) return;
		sync_totals(st);
		const currency = st.currency;
		const selected = selected_row(st);
		const cash_selected = is_cash_row(selected);

		$root.find(".nz-total, .nz-total-live").text(fmt(st.total, currency));
		$root.find(".nz-paid-already").text(fmt(st.paid_already, currency));
		$root.find(".nz-outstanding").text(fmt(st.outstanding, currency));
		$root.find(".nz-cash-received").text(fmt(st.cash_received || 0, currency));
		$root.find(".nz-applied").text(fmt(st.applied, currency));
		$root.find(".nz-change").text(fmt(st.change, currency));
		$root.find(".nz-remaining").text(fmt(remaining_due(st), currency));
		$root.find(".nz-row-cash-received").toggleClass(
			"is-dimmed",
			!cash_selected && !has_payment_amount(st.cash_received)
		);
		$root.find(".is-change").toggleClass("is-change-prominent", flt(st.change) > 0.0001);
		$root
			.find(".nz-amount-value")
			.text(st.buffer === "" ? fmt(0, currency) : st.buffer);
		$root
			.find(".nz-amount-caption")
			.text(cash_selected ? __("Cash Received") : __("Amount"));

		$root.find(".nz-pay-mode").each(function () {
			const mode = $(this).attr("data-mode");
			$(this).toggleClass("is-selected", mode === st.selected_mode);
			const row = st.modes.find((m) => m.mode_of_payment === mode);
			$(this)
				.find(".nz-pay-mode__amount")
				.text(row && flt(row.amount) ? fmt(row.amount, currency) : "");
		});

		const confirm_label =
			is_return_state(st) || has_entered_payment(st) ? __("Confirm Payment") : __("Execute");
		$root.find(".nz-action-confirm").text(confirm_label);

		const breakdown = st.modes
			.filter((r) => has_payment_amount(r.amount))
			.map(
				(r) => `
				<div class="nz-breakdown-row">
					<span>${frappe.utils.escape_html(__(r.mode_of_payment))}</span>
					<strong>${fmt(r.amount, currency)}</strong>
				</div>`
			)
			.join("");
		$root
			.find(".nz-breakdown")
			.html(breakdown || `<div class="nz-breakdown-empty">${__("No payments entered")}</div>`);

		$root.find(".nz-denoms-wrap").toggleClass("is-disabled", !cash_selected);
		$root.find(".nz-denom-btn").prop("disabled", !cash_selected);
	}

	function handle_key(st, key) {
		if (key === "C") {
			st.buffer = "";
			apply_buffer_to_selected(st);
			return;
		}
		if (key === "Backspace") {
			st.buffer = String(st.buffer).slice(0, -1);
			apply_buffer_to_selected(st);
			return;
		}
		if (key === ".") {
			if (String(st.buffer).includes(".")) return;
			st.buffer = st.buffer === "" ? "0." : `${st.buffer}.`;
			apply_buffer_to_selected(st);
			return;
		}
		if (/^\d$/.test(key)) {
			const next = `${st.buffer}${key}`;
			if (next.replace(/^0+(?=\d)/, "").split(".")[1]?.length > st.precision) return;
			st.buffer = st.buffer === "0" ? key : next;
			apply_buffer_to_selected(st);
		}
	}

	async function apply_payments_to_frm(st) {
		const frm = st.frm;
		const offline = window.nozom_pos?.offline?.network && !nozom_pos.offline.network.is_online();
		const is_unpaid = !has_entered_payment(st);
		const helper = nozom_pos.offline?.payment_modes;
		const refund = is_return_state(st);

		align_doc_rounding(frm.doc, controller?.settings);

		// Enrich mode rows with accounts from profile/settings before apply.
		const by_mode = {};
		(frm.doc.payments || []).forEach((p) => {
			if (p.mode_of_payment && p.account) by_mode[p.mode_of_payment] = p;
		});
		(helper?.list_from_settings?.(controller?.settings) || []).forEach((p) => {
			if (p.mode_of_payment && p.account) by_mode[p.mode_of_payment] = p;
		});
		(st.modes || []).forEach((row) => {
			if (!row.account && by_mode[row.mode_of_payment]?.account) {
				row.account = by_mode[row.mode_of_payment].account;
			}
			if (!row.type && by_mode[row.mode_of_payment]?.type) {
				row.type = by_mode[row.mode_of_payment].type;
			}
		});

		// Unpaid / credit (Execute): clear payment rows — do not invent Cash=0.
		// Returns with a non-zero refund due must never take this path.
		if (is_unpaid) {
			if (return_requires_refund(st)) {
				const err = new Error(__("Enter the refund payment before confirming the return."));
				err.nozom_application_error = true;
				err.exc_type = "ValidationError";
				throw err;
			}
			frm.clear_table("payments");
			frm.doc.paid_amount = 0;
			frm.doc.base_paid_amount = 0;
			frm.doc.change_amount = 0;
			frm.doc.base_change_amount = 0;
			const total_due = invoice_total(frm.doc);
			frm.doc.outstanding_amount = flt(total_due, st.precision);
			if (offline && nozom_pos.offline.totals?.apply_payments_local) {
				nozom_pos.offline.totals.apply_payments_local(frm, [], {
					precision: st.precision,
					change: 0,
				});
			} else {
				try {
					frm.cscript.calculate_outstanding_amount?.(false);
				} catch (e) {
					/* outstanding already set */
				}
				sync_paid_amount_from_payments(frm, st.precision);
			}
			frm.refresh_field("payments");
			frm.refresh_field("paid_amount");
			frm.refresh_field("change_amount");
			frm.refresh_field("outstanding_amount");
			return;
		}

		// Paid / partial — require mode + company account; never invent GL accounts.
		helper?.assert_paid_rows_have_accounts?.(frm, st.modes);

		if (offline && nozom_pos.offline.totals?.apply_payments_local) {
			nozom_pos.offline.totals.apply_payments_local(frm, st.modes, {
				precision: st.precision,
				change: st.change,
			});
			align_doc_rounding(frm.doc, controller?.settings);
			sync_paid_amount_from_payments(frm, st.precision);
			frm.refresh_field("payments");
			frm.refresh_field("paid_amount");
			frm.refresh_field("change_amount");
			frm.refresh_field("outstanding_amount");
			return;
		}

		try {
			const payable = (st.modes || []).filter((row) =>
				refund ? flt(row.amount) < -0.0000001 : flt(row.amount) > 0.0000001
			);
			frm.clear_table("payments");
			for (const row of payable) {
				const payment = frm.add_child("payments");
				payment.mode_of_payment = row.mode_of_payment;
				payment.account = cstr(row.account || "").trim();
				payment.type = row.type || "";
				payment.amount = flt(row.amount, st.precision);
				payment.base_amount = flt(
					payment.amount * (flt(frm.doc.conversion_rate) || 1),
					st.precision
				);
			}
			// Always sync paid_amount from rows first. For returns, ERPNext
			// calculate_outstanding_amount only recalculates paid then returns —
			// and frm.set_value inside it can race before submit.
			sync_paid_amount_from_payments(frm, st.precision);
			if (refund) {
				frm.doc.change_amount = 0;
				frm.doc.base_change_amount = 0;
				frm.doc.outstanding_amount = flt(
					invoice_total(frm.doc) - frm.doc.paid_amount,
					st.precision
				);
			} else {
				frm.cscript.calculate_outstanding_amount?.(false);
				sync_paid_amount_from_payments(frm, st.precision);
			}
			frm.refresh_field("payments");
			frm.refresh_field("paid_amount");
			frm.refresh_field("change_amount");
			frm.refresh_field("outstanding_amount");
		} catch (e) {
			console.warn("NOZOM POS payment preparation failed", e);
			const request = window.nozom_pos?.offline?.request;

			if (!request?.is_network_failure?.(e)) {
				request?.mark_if_unreachable?.(e);
				throw e;
			}

			request.mark_if_unreachable(e);
			if (nozom_pos.offline.network.is_online()) throw e;

			nozom_pos.offline.totals.apply_payments_local(frm, st.modes, {
				precision: st.precision,
				change: st.change,
			});
			align_doc_rounding(frm.doc, controller?.settings);
			sync_paid_amount_from_payments(frm, st.precision);
			frm.refresh_field("payments");
			frm.refresh_field("paid_amount");
			frm.refresh_field("change_amount");
			frm.refresh_field("outstanding_amount");
		}
	}

	async function confirm(dialog, st) {
		if (processing || st.phase !== "pay" || st.completed) return;
		sync_totals(st);

		if (st.mode === "collect") {
			await confirm_collect(dialog, st);
			return;
		}

		const allow_partial = cint(controller?.settings?.allow_partial_payment);
		const is_unpaid = !has_entered_payment(st);

		// Paid Now = 0 → unpaid / credit sale (Execute). Always allowed for sales.
		// Non-zero returns must record a refund payment — never silently submit unpaid.
		if (is_unpaid && return_requires_refund(st)) {
			notify(__("Enter the refund payment before confirming the return."), "orange");
			return;
		} else if (is_unpaid) {
			/* proceed unpaid sale */
		} else if (!is_return_state(st) && !allow_partial && remaining_due(st) > 0.0000001) {
			notify(__("You cannot submit the order without payment."), "orange");
			return;
		}

		// Reject non-cash overpayment with no cash to absorb change.
		// Return refunds stay negative and do not produce sale change.
		if (!is_return_state(st)) {
			const over = flt(st.tendered - signed_outstanding(st), st.precision);
			if (over > 0.0000001 && st.change + 0.0000001 < over) {
				notify(__("Only Cash payments can exceed the amount due."), "orange");
				return;
			}
		}

		// Duplicate-submit lock — stays locked through success; only unlock on real failure.
		processing = true;
		dialog.$wrapper.find(".nz-action").prop("disabled", true);
		const request = window.nozom_pos?.offline?.request;

		const enter_success = (result) => {
			st.completed = true;
			st.phase = "success";
			st.result = result;
			controller.toggle_components?.(false);
			controller.payment?.toggle_component?.(false);
			dialog.set_title(result.offline ? __("Sale Saved Offline") : __("Payment Successful"));
			dialog.$wrapper.find(".modal-body").html(success_html(result));
			dialog.$wrapper.find(".modal-footer").addClass("hide");
			bind_success_actions(dialog, result, st);
		};

		try {
			// Refresh draft date automatically.
			controller.refresh_existing_draft_date();

			await request?.with_safe_freeze?.(__("Processing payment..."), async () => {
				if (nozom_pos.offline?.network?.ensure_fresh) {
					await nozom_pos.offline.network.ensure_fresh();
				}

				// If a prior attempt already submitted, never apply_payments / save again.
				if (cint(st.frm?.doc?.docstatus) === 1) {
					const recovered = controller.build_checkout_success_payload?.(st.frm.doc) || {
						offline: false,
						name: st.frm.doc.name,
						doctype: st.frm.doc.doctype,
						total: st.total,
						paid_amount: flt(st.frm.doc.paid_amount),
						outstanding_amount: flt(st.frm.doc.outstanding_amount),
						payment_status: "Paid",
						currency: st.currency,
					};
					recovered.tendered = st.tendered;
					recovered.change = st.change;
					recovered.applied = st.applied;
					recovered.cash_received = st.cash_received;
					await controller.clear_local_cart?.();
					try {
					    nozom_pos.keyboard_cashier?.rememberLastReceipt?.(
					        controller, recovered, st.frm?.doc
					    );
					} catch (keyboard_error) {
					    console.warn("NOZOM receipt shortcut:", keyboard_error);
					}
					enter_success(recovered);
					return;
				}

				await apply_payments_to_frm(st);

				// Re-assert unpaid state immediately before submit (guards against mop reseed).
				// Never strip refund rows from a return that still has a refund due.
				if (!has_entered_payment(st) && !return_requires_refund(st)) {
					st.frm.clear_table("payments");
					st.frm.doc.paid_amount = 0;
					st.frm.doc.base_paid_amount = 0;
					st.frm.doc.change_amount = 0;
					st.frm.doc.base_change_amount = 0;
					st.frm.refresh_field("payments");
				}

				// Stage 55 — financial completeness before the committing path.
				nozom_pos.offline?.totals?.prepare_for_online_save?.(st.frm);

				const result = await controller.submit_invoice_with_offline_support({
					from_checkout_popup: true,
				});
				if (!result) {
					controller.cart?.toggle_checkout_btn?.(true);
					const check = nozom_pos.offline?.tx_queue?.can_queue_sale?.(
						st.frm.doc,
						controller.settings
					);
					const reason =
						check && !check.ok
							? check.reason
							: __("Could not complete payment.");
					notify(reason, "red");
					return;
				}
				if (result.pending_verification || result.nozom_unknown_outcome) {
					notify(
						__(
							"Payment outcome could not be confirmed. The sale was preserved for verification."
						),
						"orange"
					);
					return;
				}

				// Resolve local draft after successful checkout
				const draft_id = st.frm?.doc?._nozom_local_draft_id;
				if (draft_id && nozom_pos.offline.draft_store) {
					await nozom_pos.offline.draft_store.resolve(draft_id);
				}

				result.tendered = st.tendered;
				result.change = st.change;
				result.applied = st.applied;
				result.cash_received = st.cash_received;
				if (result.paid_amount == null) result.paid_amount = st.applied;
				if (result.outstanding_amount == null) {
					result.outstanding_amount = remaining_due(st);
				}

				try {
				    nozom_pos.keyboard_cashier?.rememberLastReceipt?.(
				        controller, result, st.frm?.doc
				    );
				} catch (keyboard_error) {
				    console.warn("NOZOM receipt shortcut:", keyboard_error);
				}
				enter_success(result);
			}, { max_ms: 35000, freeze: true });
		} catch (e) {
			console.error("NOZOM POS payment failed:", e);

			// Ambiguous / false error after real submit — recover success UI.
			if (
				cint(st.frm?.doc?.docstatus) === 1 ||
				controller.is_update_after_submit_error?.(e) ||
				/^submitted\.?$/i.test(cstr(e?.message || "").trim())
			) {
				try {
					const recovered =
						(await controller.recover_if_already_submitted?.()) ||
						controller.build_checkout_success_payload?.(st.frm.doc);
					if (recovered) {
						recovered.tendered = st.tendered;
						recovered.change = st.change;
						recovered.applied = st.applied;
						recovered.cash_received = st.cash_received;
						await controller.clear_local_cart?.();
						nozom_pos.offline?.network?.mark_reachable?.({ reason: "checkout_recovered" });
						try {
						    nozom_pos.keyboard_cashier?.rememberLastReceipt?.(
						        controller, recovered, st.frm?.doc
						    );
						} catch (keyboard_error) {
						    console.warn("NOZOM receipt shortcut:", keyboard_error);
						}
						enter_success(recovered);
						return;
					}
				} catch (recover_err) {
					console.warn("NOZOM POS submit recover failed:", recover_err);
				}
			}

			if (!e?.nozom_local_validation && !e?.nozom_unknown_outcome) {
				request?.mark_if_unreachable?.(e);
			}

			request?.force_unfreeze?.();
			controller.cart?.toggle_checkout_btn?.(true);
			notify(e.nozom_reason || e.message || __("Could not complete payment."), "red");
		} finally {
			request?.force_unfreeze?.();
			// Unlock only if still on pay phase and not completed — never re-arm after success.
			if (st.phase === "pay" && !st.completed) {
				processing = false;
				dialog.$wrapper.find(".nz-action").prop("disabled", false);
			} else {
				processing = true;
				dialog.$wrapper.find(".nz-action").prop("disabled", true);
			}
		}
	}

	async function confirm_collect(dialog, st) {
		sync_totals(st);
		if (st.applied <= 0) {
			notify(__("Enter a payment amount greater than zero."), "orange");
			return;
		}

		// Reject non-cash overpayment with no cash to absorb change
		const over = flt(st.tendered - st.outstanding, st.precision);
		if (over > 0.0000001 && st.change + 0.0000001 < over) {
			notify(__("Only Cash payments can exceed the amount due."), "orange");
			return;
		}

		// POST applied amounts only — never send cash change as payment
		const payments = payments_for_server(st);
		if (!payments.length) {
			notify(__("Enter a payment amount greater than zero."), "orange");
			return;
		}

		if (st.prior_consolidated && payments.length !== 1) {
			notify(__("Choose one payment method per collection."), "orange");
			return;
		}

		const previously_paid = flt(st.paid_already, st.precision);
		const cash_received = flt(st.cash_received, st.precision);
		const applied_now = flt(st.applied, st.precision);
		const change_now = flt(st.change, st.precision);

		processing = true;
		dialog.$wrapper.find(".nz-action").prop("disabled", true);
		const request = window.nozom_pos?.offline?.request;
		try {
			await request?.with_safe_freeze?.(__("Recording payment..."), async () => {
				let r;
				if (st.prior_consolidated) {
					// Sticky idempotency key until server confirms successful posting.
					st.prior_request_id ||= (window.crypto?.randomUUID?.() ||
						`${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^a-zA-Z0-9_-]/g, "");
					r = await frappe.call({
						method: "nozom_pos.api.period_collection_ui.collect_consolidated_from_pos",
						args: {pos_invoice: st.invoice.name, mode_of_payment: payments[0].mode_of_payment,
							amount: flt(payments[0].amount, st.precision), request_id: st.prior_request_id},
						freeze: false,
					});
					// Posting succeeded. Do not re-post if a follow-up display fetch fails.
					st.prior_request_id = null;
					const view = await frappe.call({
						method: "nozom_pos.api.period_collection_display.get_consolidated_payment_view",
						args: {pos_invoice: st.invoice.name}, freeze: false,
					}).catch(() => ({message: {}}));
					const view_data = view.message || {};
					r.message = {invoice: {doctype: st.invoice.doctype, name: st.invoice.name,
						grand_total: st.total, paid_amount: view_data.nozom_collection_paid ?? (previously_paid + applied_now),
						outstanding_amount: view_data.nozom_collection_outstanding ?? Math.max(0, st.outstanding - applied_now)}};
				} else {
				r = await (request
					? request.call({
							method: "nozom_pos.api.payment.receive_invoice_payment",
							args: {
								doctype: st.invoice.doctype,
								name: st.invoice.name,
								payments,
							},
							timeout_ms: 12000,
							timeout_label: "collect_payment",
					  })
					: frappe.call({
							method: "nozom_pos.api.payment.receive_invoice_payment",
							args: {
								doctype: st.invoice.doctype,
								name: st.invoice.name,
								payments,
							},
							freeze: false,
					  }));

				}
				const invoice = r.message?.invoice || {};
				const result = {
					offline: false,
					collect: true,
					doctype: invoice.doctype || st.invoice.doctype,
					name: invoice.name || st.invoice.name,
					total: flt(invoice.rounded_total) || flt(invoice.grand_total) || st.total,
					previously_paid,
					paid_already: previously_paid,
					tendered: st.tendered,
					cash_received,
					applied: applied_now,
					paid_now: applied_now,
					paid_amount: flt(invoice.paid_amount),
					outstanding_amount: flt(invoice.outstanding_amount),
					change: change_now,
					currency: st.currency,
					payment_status:
						flt(invoice.outstanding_amount) <= 0.0001
							? "Paid"
							: flt(invoice.paid_amount) > 0
							? "Partially Paid"
							: "Unpaid",
					has_kitchen: Boolean(controller?.settings?.print_format_2),
					print_format: controller?.frm?.pos_print_format || controller?.settings?.print_format,
					kitchen_format: controller?.settings?.print_format_2,
					letter_head: st.invoice.letter_head,
					language: frappe.boot.lang,
				};

				st.phase = "success";
				st.result = result;
				dialog.set_title(__("Payment Successful"));
				dialog.$wrapper.find(".modal-body").html(success_html(result));
				dialog.$wrapper.find(".modal-footer").addClass("hide");
				bind_success_actions(dialog, result, st);
				// Success screen is enough — no duplicate toast

				// refresh_list resets the summary; restore the selected invoice after refresh.
				try {
					const refresh = controller?.recent_order_list?.refresh_list?.bind(controller.recent_order_list)
						|| st.order_summary?.events?.refresh_list;
					if (refresh) await refresh();
				} catch (e) { console.warn(e); }
				try {
					if (st.prior_consolidated && st.order_summary) {
						const fresh = await frappe.db.get_doc(st.invoice.doctype, st.invoice.name);
						st.order_summary.load_summary_of(fresh);
						await st.order_summary.refresh_consolidated_display(fresh);
					} else {
						await st.order_summary?.reload_summary_from_server?.();
					}
				} catch (e) { console.warn(e); }
			}, { max_ms: 12000, freeze: true });
		} catch (e) {
			console.error("NOZOM POS collect payment failed:", e);
			request?.mark_if_unreachable?.(e);
			request?.force_unfreeze?.();
			notify(e.message || __("Could not complete payment."), "red");
		} finally {
			processing = false;
			request?.force_unfreeze?.();
			if (st.phase === "pay") {
				dialog.$wrapper.find(".nz-action").prop("disabled", false);
			}
		}
	}

	async function save_draft_from_popup(dialog) {
		if (processing) return;
		if (controller.is_cart_empty?.()) {
			notify(__("Add items to save a draft."), "orange");
			return;
		}

		processing = true;
		dialog.$wrapper.find(".nz-action").prop("disabled", true);
		try {
			const saved = await controller.save_draft_event?.({ from_checkout: true });
			if (!saved?.saved) {
				dialog.$wrapper.find(".nz-action").prop("disabled", false);
				return;
			}
			dialog.$wrapper.one("hidden.bs.modal", () => {
				controller.show_draft_saved_dialog(saved);
			});
			dialog.hide();
			nozom_pos.offline?.request?.cleanup_checkout_ui?.(dialog.$wrapper);
		} catch (e) {
			console.error(e);
			notify(e.message || __("Could not save draft."), "red");
			dialog.$wrapper.find(".nz-action").prop("disabled", false);
		} finally {
			processing = false;
			nozom_pos.offline?.request?.force_unfreeze?.();
		}
	}

	async function reset_temp_payments(st) {
		if (st?.mode === "collect") return;
		const frm = st?.frm;
		if (!frm?.doc) return;
		for (const row of st.modes || []) {
			row.amount = 0;
			const payment = (frm.doc.payments || []).find((p) => p.mode_of_payment === row.mode_of_payment);
			if (payment) {
				await frappe.model.set_value(payment.doctype, payment.name, "amount", 0);
			}
		}
		frm.cscript.calculate_outstanding_amount?.();
		frm.refresh_field("payments");
	}

	function back_to_order(dialog, st) {
		if (processing) return;
		if (st?.mode === "collect") {
			dialog.hide();
			nozom_pos.offline?.request?.cleanup_checkout_ui?.(dialog.$wrapper);
			return;
		}
		reset_temp_payments(st).finally(() => {
			dialog.hide();
			nozom_pos.offline?.request?.cleanup_checkout_ui?.(dialog.$wrapper);
			controller.cart?.toggle_checkout_btn?.(true);
			controller.payment?.toggle_component?.(false);
			controller.item_selector?.toggle_component?.(true);
			controller.toggle_components?.(true);
			controller.update_draft_btn_state?.();
		});
	}

	function cancel_order(dialog) {
		if (processing) return;
		frappe.confirm(
			__(
				"Cancel this order? The cart will be cleared and any saved Draft will be permanently deleted."
			),
			async () => {
				processing = true;
				dialog.$wrapper.find(".nz-action").prop("disabled", true);
				frappe.dom.freeze(__("Cancelling order..."));
				try {
					await controller.cancel_current_order?.({ skip_confirm: true });
					dialog.hide();
					nozom_pos.offline?.request?.cleanup_checkout_ui?.(dialog.$wrapper);
					notify(__("Order cancelled"), "orange");
				} catch (e) {
					console.error(e);
					notify(e.message || __("Could not cancel order."), "red");
					dialog.$wrapper.find(".nz-action").prop("disabled", false);
				} finally {
					processing = false;
					nozom_pos.offline?.request?.force_unfreeze?.();
				}
			}
		);
	}

	function bind_success_actions(dialog, result, st) {
		dialog.$wrapper.find(".nozom-success-new-sale").on("click", () => {
			if (st?.mode === "collect") {
				finish_collect(dialog, st);
			} else {
				finish_new_sale(dialog);
			}
		});
		dialog.$wrapper.find(".nozom-success-print-receipt").on("click", () => {
			const router = nozom_pos.printing;
			// Offline / provisional — always through central router + prepared formats.
			if (result.offline && (result.tx || result.local_receipt_no)) {
				const tx = result.tx || result;
				if (router?.print_document) {
					router.print_document({
						offline: true,
						tx,
						kitchen: false,
						print_format: result.print_format,
						settings: cur_pos?.settings,
						pos_profile: cur_pos?.pos_profile || tx.pos_profile || "",
						job_type: "RECEIPT",
					});
				} else {
					nozom_pos.offline.local_print.print_receipt(tx);
				}
				return;
			}
			if (!result.doctype || !result.name) return;
			if (!router?.print_document) {
				frappe.utils.print(
					result.doctype,
					result.name,
					result.print_format,
					result.letter_head,
					result.language || frappe.boot.lang
				);
				return;
			}
			router.print_document({
				doctype: result.doctype,
				name: result.name,
				print_format: result.print_format,
				letter_head: result.letter_head,
				language: result.language || frappe.boot.lang,
				pos_profile: cur_pos?.pos_profile || "",
				settings: cur_pos?.settings,
				kitchen: false,
				job_type: result.is_return ? "RETURN" : "RECEIPT",
			});
		});
		dialog.$wrapper.find(".nozom-success-print-kitchen").on("click", () => {
			const router = nozom_pos.printing;
			if (result.offline && (result.tx || result.local_receipt_no)) {
				const tx = result.tx || result;
				if (router?.print_document) {
					router.print_document({
						offline: true,
						tx,
						kitchen: true,
						print_format: result.kitchen_format,
						settings: cur_pos?.settings,
						pos_profile: cur_pos?.pos_profile || tx.pos_profile || "",
						job_type: "KITCHEN",
					});
				} else {
					nozom_pos.offline.local_print.print_kitchen(tx);
				}
				return;
			}
			if (!result.doctype || !result.name || !result.kitchen_format) return;
			if (!router?.print_document) {
				frappe.utils.print(
					result.doctype,
					result.name,
					result.kitchen_format,
					result.letter_head,
					result.language || frappe.boot.lang
				);
				return;
			}
			router.print_document({
				doctype: result.doctype,
				name: result.name,
				print_format: result.kitchen_format,
				letter_head: result.letter_head,
				language: result.language || frappe.boot.lang,
				pos_profile: cur_pos?.pos_profile || "",
				settings: cur_pos?.settings,
				kitchen: true,
				job_type: "KITCHEN",
			});
		});
	}

	function finish_collect(dialog, st) {
		try {
			dialog.hide();
		} catch (e) {
			console.warn(e);
		}
		nozom_pos.offline?.request?.cleanup_checkout_ui?.(dialog?.$wrapper);
		st?.order_summary?.reload_summary_from_server?.();
		controller?.recent_order_list?.refresh_list?.();
	}

	function finish_new_sale(dialog) {
		try {
			dialog.hide();
		} catch (e) {
			console.warn(e);
		}
		nozom_pos.offline?.request?.cleanup_checkout_ui?.(dialog?.$wrapper);
		controller.load_new_invoice_on_pos();
		controller.toggle_components(true);
		controller.payment?.toggle_component?.(false);
		controller.cart?.toggle_checkout_btn?.(true);
		controller.update_draft_btn_state?.();
		setTimeout(() => {
			nozom_pos.offline?.request?.cleanup_checkout_ui?.(dialog?.$wrapper);
		}, 50);
	}

	function bind_pay_events(dialog, st) {
		const $body = dialog.$wrapper;
		$body.off(".nozom_checkout");

		$body.on("click.nozom_checkout", ".nz-pay-mode", function () {
			switch_selected_mode(st, $(this).attr("data-mode"));
			refresh_ui(dialog, st);
		});

		$body.on("click.nozom_checkout", ".nz-key", function () {
			handle_key(st, $(this).attr("data-key"));
			refresh_ui(dialog, st);
		});

		$body.on("click.nozom_checkout", ".nz-quick", function () {
			const q = $(this).attr("data-quick");
			const row = selected_row(st);
			if (!row) return;
			if (q === "clear") {
				clear_selected_amount(st);
			} else if (q === "exact") {
				apply_exact_amount(st);
			}
			refresh_ui(dialog, st);
		});

		$body.on("click.nozom_checkout", ".nz-denom-btn", function () {
			if ($(this).prop("disabled")) return;
			add_to_selected(st, flt($(this).attr("data-denom")));
			refresh_ui(dialog, st);
		});

		$body.on("click.nozom_checkout", ".nz-action-confirm", () => confirm(dialog, st));
		$body.on("click.nozom_checkout", ".nz-action-draft", () => save_draft_from_popup(dialog));
		$body.on("click.nozom_checkout", ".nz-action-back", () => back_to_order(dialog, st));
		$body.on("click.nozom_checkout", ".nz-action-cancel", () => cancel_order(dialog));

		$(document)
			.off("keydown.nozom_checkout")
			.on("keydown.nozom_checkout", (e) => {
				if (!dialog.display) return;
				if (st.phase !== "pay") {
					if (e.key === "Enter") finish_new_sale(dialog);
					return;
				}
				if (e.key === "Escape") {
					back_to_order(dialog, st);
					return;
				}
				if (e.key === "Enter") {
					e.preventDefault();
					confirm(dialog, st);
					return;
				}
				if (e.key === "Backspace") {
					e.preventDefault();
					handle_key(st, "Backspace");
					refresh_ui(dialog, st);
					return;
				}
				if (/^[0-9.]$/.test(e.key)) {
					handle_key(st, e.key);
					refresh_ui(dialog, st);
				}
			});
	}

	function seed_payments_from_profile(frm, settings) {
		const helper = nozom_pos.offline?.payment_modes;
		if (helper?.sync_onto_frm) {
			return helper.sync_onto_frm(frm, helper.list_from_settings(settings));
		}

		const profile_payments = settings?.payments || [];
		if (!profile_payments.length) {
			return (frm.doc.payments || []).some((p) => p.mode_of_payment);
		}

		frm.clear_table("payments");
		profile_payments.forEach((pay) => {
			if (!pay.mode_of_payment) return;
			const row = frm.add_child("payments");
			row.mode_of_payment = pay.mode_of_payment;
			row.amount = 0;
			row.default = pay.default;
			row.account = pay.account;
			row.type = pay.type;
		});
		frm.refresh_field("payments");
		return (frm.doc.payments || []).some((p) => p.mode_of_payment);
	}

	function show_dialog(st, title) {
		if (dialog) {
			dialog.$wrapper.off(".nozom_checkout");
			$(document).off("keydown.nozom_checkout");
			dialog.hide();
		}

		dialog = new frappe.ui.Dialog({
			title: title || __("Checkout"),
			size: "extra-large",
			static: true,
			fields: [{ fieldtype: "HTML", fieldname: "checkout_html" }],
		});

		dialog.fields_dict.checkout_html.$wrapper.html(panel_html(st));
		dialog.$wrapper.addClass("nozom-checkout-dialog nozom-pos-centered-dialog");
		dialog.$wrapper.find(".modal-header").addClass("hide").css("display", "none");
		dialog.$wrapper.find(".modal-footer").addClass("hide");
		nozom_pos.i18n?.apply_direction?.(nozom_pos.i18n.get());
		dialog.show();
		nozom_pos.i18n?.apply_direction?.(nozom_pos.i18n.get());
		bind_pay_events(dialog, st);
		refresh_ui(dialog, st);

		dialog.$wrapper.on("hidden.bs.modal", () => {
			$(document).off("keydown.nozom_checkout");
			processing = false;
			nozom_pos.offline?.request?.cleanup_checkout_ui?.(dialog.$wrapper);
			if (st?.phase === "pay" && st.mode !== "collect") {
				controller.cart?.toggle_checkout_btn?.(true);
			}
		});

		return true;
	}

	async function open(ctrl) {
        if (ctrl._nozom_keyboard_checkout_opening) {
            return false;
        }

        const keyboardPreference =
            nozom_pos.keyboard_cashier?.takePaymentIntent?.(ctrl);

        ctrl._nozom_keyboard_checkout_opening = true;

        try {
            return await open_checkout(
                ctrl, keyboardPreference
            );
        } finally {
            ctrl._nozom_keyboard_checkout_opening = false;
        }
    }

    async function open_checkout(ctrl, keyboardPreference) {
		controller = ctrl;
		processing = false;
		const frm = ctrl.frm;
		if (!frm?.doc?.items?.length) {
			notify(__("You cannot submit empty order."), "orange");
			return false;
		}

		align_doc_rounding(frm.doc, ctrl.settings);
		const helper = nozom_pos.offline?.payment_modes;
		if (helper?.resolve_for_checkout) {
			await helper.resolve_for_checkout(ctrl, frm);
		} else {
			seed_payments_from_profile(frm, ctrl.settings);
		}
		align_doc_rounding(frm.doc, ctrl.settings);
		frm.cscript.calculate_outstanding_amount?.();
		align_doc_rounding(frm.doc, ctrl.settings);
		state = build_state(frm);
		// Merge accounts/types from refreshed profile settings onto checkout modes.
		const enriched = helper?.list_from_settings?.(ctrl.settings) || [];
		enriched.forEach((pay) => {
			const row = state.modes.find((m) => m.mode_of_payment === pay.mode_of_payment);
			if (!row) return;
			if (pay.account) row.account = pay.account;
			if (pay.type) row.type = pay.type;
			row.default = cint(pay.default);
		});
		if (!state.modes.length) {
			frappe.msgprint(__("No Mode of Payment configured in POS Profile."));
			return false;
		}

		if (is_return_state(state)) {
			const from_controller = (ctrl._return_source_payments || []).filter(
				(p) => p?.mode_of_payment && Math.abs(flt(p.amount)) > 0.0000001
			);
			const from_frm = (frm.doc.payments || [])
				.filter((p) => p.mode_of_payment && Math.abs(flt(p.amount)) > 0.0000001)
				.map((p) => ({
					mode_of_payment: p.mode_of_payment,
					amount: Math.abs(flt(p.amount)),
					account: cstr(p.account || "").trim(),
					type: p.type || "",
					default: cint(p.default),
				}));
			assign_return_opening_payments(state, from_controller.length ? from_controller : from_frm);
			// Ensure profile modes remain available for cashier refund-method changes.
			enriched.forEach((pay) => {
				ensure_mode_row(state, pay);
				const row = state.modes.find((m) => m.mode_of_payment === pay.mode_of_payment);
				if (!row) return;
				if (pay.account) row.account = pay.account;
				if (pay.type) row.type = pay.type;
				if (!has_payment_amount(row.amount)) row.default = cint(pay.default);
			});
		} else {
			assign_opening_payment(state);
		}
		if (!is_return_state(state) &&
            (keyboardPreference === "cash" ||
             keyboardPreference === "card")) {

            const configured =
                helper?.list_from_settings?.(ctrl.settings) || [];

            const eligible = state.modes.filter(row =>
                configured.some(pay =>
                    pay.mode_of_payment === row.mode_of_payment &&
                    pay.type === row.type &&
                    pay.account === row.account
                )
            );

            const preferred =
                nozom_pos.keyboard_cashier?.preferredPaymentMode?.(
                    eligible, keyboardPreference
                );

            if (preferred) {
                switch_selected_mode(state, preferred);
            } else {
                notify(
                    __("Select the payment method manually."),
                    "orange"
                );
            }
        }

		set_buffer_from_selected(state);
		sync_totals(state);

		return show_dialog(state, __("Checkout"));
	}

	/**
	 * Continue Payment / Add Payment for a submitted invoice.
	 * Reuses the same Checkout UI; payments go through receive_invoice_payment.
	 */
	function open_collect(ctrl, opts = {}) {
		controller = ctrl;
		processing = false;

		const modes = opts.modes || [];
		if (!modes.length) {
			frappe.msgprint(__("No Mode of Payment configured in POS Profile."));
			return false;
		}

		const profile_modes = nozom_pos.offline?.payment_modes?.list_from_settings?.(ctrl?.settings) || [];
		const collect_modes = modes.map((mode) => {
			const name = typeof mode === "string" ? cstr(mode).trim() : cstr(mode?.mode_of_payment).trim();
			const source = typeof mode === "object" && mode ? mode : {};
			const known = profile_modes.find((row) => row.mode_of_payment === name) || {};
			const has_default = source.default !== undefined && source.default !== null && source.default !== "";
			return {
				mode_of_payment: name,
				account: cstr(source.account || known.account || "").trim(),
				type: source.type || known.type || "",
				default: has_default ? cint(source.default) : cint(known.default),
			};
		});

		state = build_collect_state({
			invoice: opts.invoice,
			modes: collect_modes,
			invoice_total: opts.invoice_total,
			outstanding_amount: opts.outstanding_amount,
			paid_amount: opts.paid_amount,
			currency: opts.currency,
			order_summary: opts.order_summary,
		});

		state.prior_consolidated = Boolean(opts.prior_consolidated);
		assign_opening_payment(state);
		set_buffer_from_selected(state);
		sync_totals(state);

		const title =
			flt(opts.paid_amount) > 0 ? __("Continue Payment") : __("Add Payment");
		return show_dialog(state, title);
	}

	return {
		open,
		open_collect,
		assign_opening_payment,
		assign_return_opening_payments,
		return_requires_refund,
		switch_selected_mode,
		payments_for_server,
		apply_buffer_to_selected,
		apply_exact_amount,
		clear_selected_amount,
		is_return_state,
		has_entered_payment,
		sync_totals,
		align_doc_rounding,
		sync_paid_amount_from_payments,
		invoice_total,
		apply_payments_to_frm,
	};
})();

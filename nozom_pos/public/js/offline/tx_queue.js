frappe.provide("nozom_pos.offline");

/**
 * Offline completed-sale queue (Phase C/D).
 * Statuses: QUEUED | SYNCING | SYNCED | FAILED | CONFLICT | DISCARDED
 */
nozom_pos.offline.tx_queue = (() => {
	const db = () => nozom_pos.offline.db;
	const MAX_RETRIES = 8;

	function terminal_id() {
		const key = "nozom_pos_terminal_id";
		let id = localStorage.getItem(key);
		if (!id) {
			id = frappe.utils.get_random(10) + "-" + Date.now().toString(36);
			localStorage.setItem(key, id);
		}
		return id;
	}

	function uuid() {
		if (window.crypto?.randomUUID) return window.crypto.randomUUID();
		return `${Date.now()}-${frappe.utils.get_random(12)}`;
	}

	async function next_local_receipt_no() {
		const id = "local_receipt_seq";
		// Atomic read-modify-write so concurrent tabs cannot reuse a sequence.
		const outcome = await db().atomic_update("meta", id, (current) => {
			const seq = cint(current?.seq) + 1;
			return { id, seq, updated_at: new Date().toISOString() };
		});
		const seq = cint(outcome?.record?.seq);
		if (!seq) {
			throw new Error(__("Could not allocate local receipt sequence."));
		}
		const day = (frappe.datetime.now_date() || "").replace(/-/g, "");
		return `LOC-${day}-${String(seq).padStart(5, "0")}`;
	}

	function scrub_token(v) {
		if (v == null) return "";
		const s = String(v).trim();
		if (!s || s === "undefined" || s === "null" || s === "None") return "";
		return s;
	}

	function payment_label(doc_or_tx) {
		const total =
			flt(doc_or_tx.rounded_total) ||
			flt(doc_or_tx.grand_total) ||
			(erpnext.PointOfSale?.get_invoice_total
				? erpnext.PointOfSale.get_invoice_total(doc_or_tx)
				: 0);
		const paid = flt(doc_or_tx.paid_amount);
		const outstanding = flt(doc_or_tx.outstanding_amount);
		if (outstanding <= 0.0001 && paid + 0.0001 >= total) return "Paid";
		if (paid <= 0.0001) return "Unpaid";
		return "Partially Paid";
	}

	function can_queue_sale(doc, settings = {}) {
		if (!doc) return { ok: false, reason: __("No invoice document.") };
		if (cint(doc.docstatus) === 1) return { ok: false, reason: __("Invoice already submitted.") };
		if (cint(doc.is_return)) {
			return { ok: false, reason: __("Returns cannot be queued offline.") };
		}
		if (!doc.customer) {
			return { ok: false, reason: __("Customer is required for offline queue.") };
		}
		if (!doc.items?.length) {
			return { ok: false, reason: __("Cart is empty.") };
		}
		if (cint(doc.redeem_loyalty_points) || flt(doc.loyalty_amount) > 0) {
			return { ok: false, reason: __("Loyalty redemption requires an online connection.") };
		}
		if (doc.coupon_code) {
			return { ok: false, reason: __("Coupon sales require an online connection.") };
		}

		const tax_assessment = nozom_pos.offline?.totals?.tax_mode_assessment?.(doc);
		if (tax_assessment && tax_assessment.supported === false) {
			return {
				ok: false,
				reason: __(
					"This tax configuration cannot be calculated offline. Connect to complete the sale."
				),
				error_code: "UNSUPPORTED_OFFLINE_TAX_MODE",
				assessment: tax_assessment,
			};
		}

		for (const row of doc.items) {
			const has_serial = cint(row.has_serial_no) === 1 || Boolean(scrub_token(row.serial_no));
			const has_batch = cint(row.has_batch_no) === 1 || Boolean(scrub_token(row.batch_no));
			if (has_serial || has_batch) {
				return {
					ok: false,
					reason: __("Serial/Batch items cannot be queued offline in this phase."),
				};
			}
		}

		const total = erpnext.PointOfSale.get_invoice_total
			? erpnext.PointOfSale.get_invoice_total(doc)
			: flt(doc.rounded_total) || flt(doc.grand_total);
		const paid = flt(doc.paid_amount);
		const outstanding = flt(doc.outstanding_amount);
		const allow_partial =
			cint(settings.allow_partial_payment) === 1 ||
			cint(doc.allow_partial_payment) === 1;

		// Unpaid / credit (Paid = 0) is always allowed — matching online Execute path.
		if (paid <= 0.0001) {
			return { ok: true, payment_status: "Unpaid" };
		}

		// Fully paid
		if (outstanding <= 0.0001 && paid + 0.0001 >= total) {
			return { ok: true, payment_status: "Paid" };
		}

		// Partial requires Allow Partial Payment on the POS Profile
		if (!allow_partial) {
			return {
				ok: false,
				reason: __(
					"Partial payment requires Allow Partial Payment on the POS Profile."
				),
			};
		}

		return { ok: true, payment_status: payment_label(doc) };
	}

	function build_payload(frm, ctx = {}) {
		const doc = frm.doc;
		const terminal = terminal_id();
		// Reuse durable checkout identity when already minted (Stage 55).
		// Never mint a fresh UUID after an online submit was already attempted.
		const local_uuid =
			scrub_token(ctx.local_uuid) ||
			scrub_token(doc._nozom_local_uuid) ||
			scrub_token(doc.nozom_local_uuid) ||
			uuid();
		const idempotency_key =
			scrub_token(ctx.idempotency_key) ||
			scrub_token(doc.nozom_idempotency_key) ||
			`pos:${ctx.pos_profile || doc.pos_profile}:${terminal}:${local_uuid}`;

		// Keep positive payment rows only — zero paid means empty payments list.
		// Server seeds POS Profile modes with amount 0 when needed (ERPNext validate).
		const payments = (doc.payments || [])
			.filter((p) => flt(p.amount) > 0)
			.map((p) => ({
				mode_of_payment: p.mode_of_payment,
				amount: flt(p.amount),
				account: cstr(p.account || "").trim() || undefined,
				type: p.type || undefined,
			}));

		const items = (doc.items || [])
			.filter((row) => row.item_code && flt(row.qty) > 0)
			.map((row) => ({
				item_code: row.item_code,
				item_name: row.item_name,
				qty: flt(row.qty),
				uom: row.uom,
				stock_uom: row.stock_uom,
				rate: flt(row.rate),
				price_list_rate: flt(row.price_list_rate),
				discount_percentage: flt(row.discount_percentage),
				discount_amount: flt(row.discount_amount),
				notes: row.notes || "",
				warehouse: row.warehouse || doc.set_warehouse,
			}));

		const total = erpnext.PointOfSale.get_invoice_total
			? erpnext.PointOfSale.get_invoice_total(doc)
			: flt(doc.rounded_total) || flt(doc.grand_total);
		const paid = flt(doc.paid_amount);
		const outstanding = flt(doc.outstanding_amount);

		return {
			local_uuid,
			idempotency_key,
			terminal_id: terminal,
			created_at: new Date().toISOString(),
			pos_profile: ctx.pos_profile || doc.pos_profile,
			// Freeze the originating cashier opening at sale creation, not sync time.
			pos_opening: scrub_token(ctx.pos_opening) || null,
			nozom_pos_opening_entry: scrub_token(ctx.pos_opening) || null,
			company: ctx.company || doc.company,
			user: frappe.session.user,
			invoice_doctype: doc.doctype,
			customer: doc.customer,
			customer_name: doc.customer_name,
			local_customer_id: nozom_pos.offline.customer_store?.is_local_id?.(doc.customer)
				? doc.customer
				: null,
			tax_id: doc.tax_id || "",
			customer_address: doc.customer_address || "",
			address_display: doc.address_display || "",
			shipping_address_name: doc.shipping_address_name || "",
			shipping_address: doc.shipping_address || "",
			contact_mobile: doc.contact_mobile || doc.nozom_customer_phone_snapshot || "",
			nozom_address_title_snapshot: doc.nozom_address_title_snapshot || "",
			nozom_recipient_name_snapshot: doc.nozom_recipient_name_snapshot || "",
			nozom_customer_phone_snapshot: doc.nozom_customer_phone_snapshot || doc.contact_mobile || "",
			nozom_delivery_location_link_snapshot: doc.nozom_delivery_location_link_snapshot || "",
			local_address_id: doc._local_address_id || null,
			selling_price_list: doc.selling_price_list,
			currency: doc.currency,
			conversion_rate: flt(doc.conversion_rate) || 1,
			order_notes: doc.order_notes || "",
			nozom_order_number: doc.nozom_order_number || "",
			additional_discount_percentage: flt(doc.additional_discount_percentage),
			discount_amount: flt(doc.discount_amount),
			apply_discount_on: cstr(doc.apply_discount_on || "").trim() || "Grand Total",
			net_total: flt(doc.net_total),
			grand_total: flt(doc.grand_total),
			rounded_total: flt(doc.rounded_total),
			total_taxes_and_charges: flt(doc.total_taxes_and_charges),
			paid_amount: paid,
			change_amount: flt(doc.change_amount),
			outstanding_amount: outstanding,
			nozom_idempotency_key: idempotency_key,
			payment_status: payment_label({
				rounded_total: total,
				grand_total: total,
				paid_amount: paid,
				outstanding_amount: outstanding,
			}),
			allow_partial_payment: cint(ctx.settings?.allow_partial_payment),
			set_warehouse: doc.set_warehouse,
			taxes_and_charges: doc.taxes_and_charges || "",
			tax_category: doc.tax_category || "",
			rounding_adjustment: flt(doc.rounding_adjustment),
			disable_rounded_total: cint(doc.disable_rounded_total),
			taxes: (doc.taxes || []).map((t) => ({
				description: t.description,
				charge_type: t.charge_type,
				account_head: t.account_head,
				rate: flt(t.rate),
				tax_amount: flt(t.tax_amount),
				tax_amount_after_discount_amount: flt(t.tax_amount_after_discount_amount),
				included_in_print_rate: cint(t.included_in_print_rate),
				row_id: t.row_id || "",
				cost_center: t.cost_center || "",
			})),
			// Explicit empty address snapshot — do not attach defaults later.
			address_explicitly_empty:
				!cstr(doc.customer_address || "").trim() &&
				!cstr(doc.shipping_address_name || "").trim()
					? 1
					: 0,
			nozom_fulfillment_method: doc.nozom_fulfillment_method || "",
			site: frappe.boot?.sitename || window.location?.hostname || "",
			items,
			payments,
		};
	}

	function to_summary_doc(tx) {
		const status = tx.payment_status || payment_label(tx);
		let queue_status = __("Pending Sync");
		if (tx.status === "CONFLICT" || tx.error_code === "VALIDATION_FAILED") {
			queue_status =
				tx.error_code === "VALIDATION_FAILED"
					? __("Sync Failed / Validation Error")
					: __("Conflict");
		} else if (tx.status === "FAILED") {
			queue_status = __("Sync Failed");
		} else if (tx.status === "SYNCING") {
			queue_status = __("Syncing");
		} else if (tx.status === "SYNCED") {
			queue_status = __("Synced");
		}

		return {
			doctype: tx.invoice_doctype || "POS Invoice",
			name: tx.local_receipt_no,
			nozom_pos_opening_entry: scrub_token(tx.nozom_pos_opening_entry || tx.pos_opening) || "",
			customer: tx.customer,
			customer_name: tx.customer_name || tx.customer,
			owner: tx.user || frappe.session.user,
			currency: tx.currency,
			paid_amount: tx.paid_amount,
			outstanding_amount: flt(tx.outstanding_amount),
			net_total: tx.net_total,
			grand_total: tx.grand_total,
			rounded_total: tx.rounded_total,
			discount_amount: tx.discount_amount,
			additional_discount_percentage: tx.additional_discount_percentage,
			order_notes: tx.order_notes,
			nozom_order_number: tx.nozom_order_number || "",
			status: `${__(status)} · ${queue_status}`,
			payment_status: status,
			docstatus: 1,
			is_return: 0,
			items: (tx.items || []).map((row, idx) => ({
				...row,
				name: `local-item-${idx + 1}`,
			})),
			payments: tx.payments || [],
			taxes: tx.taxes || [],
			_nozom_local_queue: true,
			_nozom_tx_id: tx.id,
			_nozom_tx: tx,
		};
	}

	function backoff_ms(retry_count) {
		// Conservative: 5s → 10s → 20s → 30s → 45s → 60s (cap)
		const steps = [5000, 10000, 20000, 30000, 45000, 60000];
		const n = Math.max(0, cint(retry_count));
		return steps[Math.min(n, steps.length - 1)];
	}

	function is_ready_for_retry(tx, now = Date.now()) {
		if (!tx) return false;
		if (tx.status === "QUEUED") return true;
		if (tx.status !== "FAILED") return false;
		if (cint(tx.retry_count) >= MAX_RETRIES) return false;
		if (!tx.next_retry_at) return true;
		return new Date(tx.next_retry_at).getTime() <= now;
	}

	async function enqueue(frm, ctx = {}) {
		// A completed sale without an original opening cannot be assigned later
		// using the date or whatever cashier opening happens to be active at sync.
		if (!scrub_token(ctx.pos_opening)) {
			throw new Error(__("POS Opening Entry is required before saving an offline sale."));
		}
		const check = can_queue_sale(frm.doc, ctx.settings || {});
		if (!check.ok) {
			const err = new Error(check.reason);
			err.nozom_reason = check.reason;
			throw err;
		}

		const identity = nozom_pos.offline?.checkout_identity;
		const existing_uuid =
			scrub_token(ctx.local_uuid) ||
			scrub_token(frm.doc?._nozom_local_uuid) ||
			scrub_token(frm.doc?.nozom_local_uuid);
		if (existing_uuid && identity?.load) {
			const attempt = await identity.load(existing_uuid);
			if (attempt) {
				identity.assert_may_commit?.(attempt);
			}
		}

		const payload = build_payload(frm, ctx);
		const id = payload.local_uuid;

		// Idempotent / atomic enqueue — never overwrite SYNCED / SYNCING / CONFLICT.
		const existing = await db().get("tx_queue", id);
		if (existing) {
			const st = scrub_token(existing.status).toUpperCase();
			if (st === "SYNCED" || st === "SYNCING" || st === "CONFLICT") {
				const err = new Error(
					__("Offline sale {0} is already {1} and cannot be overwritten.", [
						existing.local_receipt_no || id,
						st,
					])
				);
				err.nozom_application_error = true;
				err.nozom_local_validation = true;
				throw err;
			}
			if (st === "QUEUED" || st === "FAILED") {
				// Same identity already queued — return existing record (idempotent).
				return existing;
			}
		}

		payload.local_receipt_no = await next_local_receipt_no();

		const record = {
			id,
			...payload,
			status: "QUEUED",
			sync_status: "QUEUED",
			retry_count: 0,
			next_retry_at: null,
			last_error: null,
			server_doctype: null,
			server_name: null,
			queued_at: new Date().toISOString(),
			updated_at: new Date().toISOString(),
		};

		const outcome = await db().atomic_update("tx_queue", id, (current) => {
			if (current) {
				const st = scrub_token(current.status).toUpperCase();
				if (st === "SYNCED" || st === "SYNCING" || st === "CONFLICT") {
					return { __abort: true, reason: st, current };
				}
				if (st === "QUEUED" || st === "FAILED") {
					return { __abort: true, reason: "already_queued", current };
				}
			}
			return record;
		});
		if (outcome?.__abort) {
			if (outcome.reason === "already_queued") return outcome.current;
			const err = new Error(
				__("Offline sale {0} is already {1} and cannot be overwritten.", [
					outcome.current?.local_receipt_no || id,
					outcome.reason,
				])
			);
			err.nozom_application_error = true;
			err.nozom_local_validation = true;
			throw err;
		}
		return outcome?.record || record;
	}

	function require_authorized_scope(scope = {}) {
		const user = scrub_token(scope.user);
		const company = scrub_token(scope.company);
		const pos_profile = scrub_token(scope.pos_profile);
		const site = scrub_token(
			scope.site || frappe.boot?.sitename || window.location?.hostname || ""
		);
		if (!user || user === "Guest" || !company || !pos_profile || !site) {
			return null;
		}
		return { user, company, pos_profile, site };
	}

	function scope_match(row, scope = {}) {
		if (!row) return false;
		const auth = require_authorized_scope(scope);
		if (!auth) return false;

		const row_user = scrub_token(row.user);
		const row_company = scrub_token(row.company);
		const row_profile = scrub_token(row.pos_profile);
		const row_site = scrub_token(row.site);

		// Fully resolved row identity — all present fields must match.
		if (row_user || row_company || row_profile) {
			if (row_user !== auth.user) return false;
			if (row_company !== auth.company) return false;
			if (row_profile !== auth.pos_profile) return false;
			if (row_site && row_site !== auth.site) return false;
			return true;
		}

		// Legacy incomplete rows: only when identity can be established safely
		// from idempotency_key prefix AND company can still be inferred.
		const key = scrub_token(row.idempotency_key);
		const m = /^pos:([^:]+):/.exec(key);
		if (m && m[1] === auth.pos_profile && scrub_token(row.company) === auth.company) {
			return true;
		}
		// Fail closed — missing scope on either side is not authorized.
		return false;
	}

	async function list_pending(scope = {}) {
		const auth = require_authorized_scope(scope);
		if (!auth) return [];
		const all = await db().get_all("tx_queue");
		return all
			.filter((row) => ["QUEUED", "FAILED", "SYNCING"].includes(row.status))
			.filter((row) => scope_match(row, auth))
			.sort((a, b) => String(a.queued_at || "").localeCompare(String(b.queued_at || "")));
	}

	async function list_ready(limit = 10, scope = {}) {
		const now = Date.now();
		const pending = await list_pending(scope);
		return pending.filter((tx) => tx.status !== "SYNCING" && is_ready_for_retry(tx, now)).slice(0, limit);
	}

	async function recover_stale_syncing({ max_age_ms = 120000, scope = {} } = {}) {
		const auth = require_authorized_scope(scope);
		if (!auth) return 0;
		const all = await db().get_all("tx_queue");
		const now = Date.now();
		let recovered = 0;
		for (const row of all || []) {
			if (row.status !== "SYNCING") continue;
			if (!scope_match(row, auth)) continue;
			const updated = Date.parse(row.updated_at || row.queued_at || "") || 0;
			if (updated && now - updated < max_age_ms) continue;
			// Do not blindly resend — mark FAILED for reconcile-first retry.
			await update(
				row.id,
				{
					status: "FAILED",
					sync_status: "FAILED",
					last_error:
						row.last_error ||
						__("Recovered abandoned sync; will reconcile before retry."),
					error_code: row.error_code || "STALE_SYNCING",
					next_retry_at: new Date().toISOString(),
				},
				auth
			);
			recovered += 1;
		}
		return recovered;
	}

	async function list_conflicts(scope = {}) {
		const auth = require_authorized_scope(scope);
		if (!auth) return [];
		const all = await db().get_all("tx_queue");
		return all
			.filter((row) => row.status === "CONFLICT")
			.filter((row) => scope_match(row, auth))
			.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
	}

	async function list_actionable(scope = {}) {
		const auth = require_authorized_scope(scope);
		if (!auth) return [];
		const all = await db().get_all("tx_queue");
		return all
			.filter((row) => ["QUEUED", "FAILED", "CONFLICT", "SYNCING"].includes(row.status))
			.filter((row) => scope_match(row, auth))
			.sort((a, b) =>
				String(b.updated_at || a.queued_at || "").localeCompare(
					String(a.updated_at || a.queued_at || "")
				)
			);
	}

	async function get(id, scope = null) {
		if (!id) return null;
		const row = await db().get("tx_queue", id);
		if (!row) return null;
		if (scope) {
			const auth = require_authorized_scope(scope);
			if (!auth || !scope_match(row, auth)) return null;
		}
		return row;
	}

	async function update(id, patch, scope = null) {
		const current = await db().get("tx_queue", id);
		if (!current) return null;
		if (scope) {
			const auth = require_authorized_scope(scope);
			if (!auth || !scope_match(current, auth)) {
				throw new Error(__("Queue record is outside the authorized scope."));
			}
		}
		const next = {
			...current,
			...patch,
			updated_at: new Date().toISOString(),
		};
		// Immutable identity: never rewrite a queued sale's original opening.
		next.pos_opening = current.pos_opening || null;
		next.nozom_pos_opening_entry =
			current.nozom_pos_opening_entry || current.pos_opening || null;
		// Preserve financial mismatch evidence across retry/discard attempts.
		if (
			current.financial_differences &&
			patch.financial_differences === undefined &&
			patch.status !== "SYNCED"
		) {
			next.financial_differences = current.financial_differences;
			next.financial_expected = current.financial_expected;
			next.financial_actual = current.financial_actual;
		}
		await db().put("tx_queue", next);
		return next;
	}

	async function mark_failed(id, message, retry_count, scope = null) {
		const next_retry =
			cint(retry_count) >= MAX_RETRIES
				? null
				: new Date(Date.now() + backoff_ms(retry_count)).toISOString();
		return update(
			id,
			{
				status: cint(retry_count) >= MAX_RETRIES ? "CONFLICT" : "FAILED",
				sync_status: cint(retry_count) >= MAX_RETRIES ? "CONFLICT" : "FAILED",
				last_error: message,
				retry_count,
				next_retry_at: next_retry,
			},
			scope
		);
	}

	async function requeue(id, scope = null) {
		const current = await get(id, scope);
		if (!current) return null;
		// Do not conceal an existing incorrect submitted server invoice on retry.
		return update(
			id,
			{
				status: "QUEUED",
				sync_status: "QUEUED",
				next_retry_at: null,
				last_error: current.financial_differences
					? current.last_error
					: null,
			},
			scope
		);
	}

	async function discard(id, scope = null) {
		return update(
			id,
			{
				status: "DISCARDED",
				sync_status: "DISCARDED",
				discarded_at: new Date().toISOString(),
			},
			scope
		);
	}

	function can_admin_discard(tx) {
		if (!tx) return false;

		return (
			["FAILED", "CONFLICT"].includes(tx.status) ||
			tx.error_code === "VALIDATION_FAILED"
		);
	}

	async function admin_discard(id, metadata = {}, scope = null) {
		const current = await get(id, scope);

		if (!current) return null;

		if (!can_admin_discard(current)) {
			throw new Error(
				__("Only failed offline transactions can be discarded.")
			);
		}

		return update(
			id,
			{
				status: "DISCARDED",
				sync_status: "DISCARDED",
				discarded_at: new Date().toISOString(),
				discarded_by: frappe.session?.user || "",
				discard_reason: cstr(metadata.reason || "").trim(),
				discarded_display_name: cstr(
					metadata.display_name || current.local_receipt_no || ""
				).trim(),
				next_retry_at: null,
				// Preserve financial mismatch evidence even after discard.
			},
			scope
		);
	}

	async function counts(scope = {}) {
		const auth = require_authorized_scope(scope);
		if (!auth) {
			return {
				queued: 0,
				failed: 0,
				syncing: 0,
				conflicts: 0,
				synced: 0,
				discarded: 0,
				scope_rejected: true,
			};
		}
		const all = (await db().get_all("tx_queue")).filter((r) => scope_match(r, auth));
		return {
			queued: all.filter((r) => r.status === "QUEUED").length,
			failed: all.filter((r) => r.status === "FAILED").length,
			syncing: all.filter((r) => r.status === "SYNCING").length,
			conflicts: all.filter((r) => r.status === "CONFLICT").length,
			synced: all.filter((r) => r.status === "SYNCED").length,
			discarded: all.filter((r) => r.status === "DISCARDED").length,
		};
	}

	return {
		terminal_id,
		MAX_RETRIES,
		can_queue_sale,
		payment_label,
		build_payload,
		to_summary_doc,
		enqueue,
		get,
		list_pending,
		list_ready,
		list_conflicts,
		list_actionable,
		recover_stale_syncing,
		scope_match,
		require_authorized_scope,
		update,
		mark_failed,
		requeue,
		discard,
		can_admin_discard,
		admin_discard,
		counts,
		backoff_ms,
	};
})();

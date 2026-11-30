frappe.provide("nozom_pos.offline");

/**
 * Stage 55/58 — durable checkout identity, state machine, and recovery.
 *
 * Outcomes:
 *   PREPARED | DISPATCHED_UNKNOWN | CONFIRMED_SERVER | CONFIRMED_OFFLINE | REJECTED
 *
 * Connectivity chooses persistence only. Never mint a second identity for an
 * in-flight or confirmed checkout. Fail closed on storage / lock errors.
 */
nozom_pos.offline.checkout_identity = (() => {
	const STORE = "checkout_attempts";
	const SCHEMA = 2;
	const LOCK_KEY = "nozom_pos_checkout_identity_lock";

	const OUTCOME = {
		PREPARED: "PREPARED",
		DISPATCHED_UNKNOWN: "DISPATCHED_UNKNOWN",
		CONFIRMED_SERVER: "CONFIRMED_SERVER",
		CONFIRMED_OFFLINE: "CONFIRMED_OFFLINE",
		REJECTED: "REJECTED",
		SUPERSEDED: "SUPERSEDED",
	};

	/** Allowed atomic transitions (from → Set(to)). */
	const TRANSITIONS = {
		[OUTCOME.PREPARED]: new Set([
			OUTCOME.DISPATCHED_UNKNOWN,
			OUTCOME.CONFIRMED_OFFLINE,
			OUTCOME.REJECTED,
			OUTCOME.SUPERSEDED,
		]),
		[OUTCOME.DISPATCHED_UNKNOWN]: new Set([
			OUTCOME.CONFIRMED_SERVER,
			OUTCOME.CONFIRMED_OFFLINE,
			OUTCOME.REJECTED,
			OUTCOME.DISPATCHED_UNKNOWN,
		]),
		[OUTCOME.CONFIRMED_SERVER]: new Set([]),
		[OUTCOME.CONFIRMED_OFFLINE]: new Set([]),
		[OUTCOME.REJECTED]: new Set([OUTCOME.SUPERSEDED]),
		[OUTCOME.SUPERSEDED]: new Set([]),
	};

	function db() {
		return nozom_pos.offline.db;
	}

	function scrub(v) {
		if (v == null) return "";
		const s = String(v).trim();
		if (!s || s === "undefined" || s === "null" || s === "None") return "";
		return s;
	}

	function uuid() {
		if (window.crypto?.randomUUID) return window.crypto.randomUUID();
		return `${Date.now()}-${frappe.utils.get_random(12)}`;
	}

	function terminal_id() {
		return nozom_pos.offline?.tx_queue?.terminal_id?.() || "unknown-terminal";
	}

	function site_name() {
		return scrub(frappe.boot?.sitename || window.location?.hostname || "");
	}

	function build_idempotency_key(pos_profile, local_uuid) {
		return `pos:${scrub(pos_profile)}:${terminal_id()}:${scrub(local_uuid)}`;
	}

	function attempt_id(local_uuid) {
		return `checkout::${scrub(local_uuid)}`;
	}

	function storage_fail(message, cause) {
		const err = new Error(message || __("Checkout identity storage failed."));
		err.nozom_application_error = true;
		err.nozom_local_validation = true;
		err.nozom_storage_error = true;
		if (cause) err.cause = cause;
		return err;
	}

	/** Same-tab reentrancy depth — nested transition while ensure_for_checkout holds the lock. */
	let lock_depth = 0;

	/**
	 * Cross-tab exclusive lock.
	 * Stage 70: callback / transition errors must NOT be rewritten as lock errors.
	 * Same-tab nested callers reuse the held lock (navigator.locks is not reentrant).
	 */
	async function with_cross_tab_lock(fn) {
		if (lock_depth > 0) {
			return await fn();
		}
		if (typeof navigator !== "undefined" && navigator.locks?.request) {
			let entered_callback = false;
			try {
				return await navigator.locks.request(
					LOCK_KEY,
					{ mode: "exclusive", ifAvailable: false },
					async (lock) => {
						if (!lock) {
							throw storage_fail(__("Could not acquire checkout identity lock."));
						}
						entered_callback = true;
						lock_depth += 1;
						try {
							return await fn();
						} finally {
							lock_depth -= 1;
						}
					}
				);
			} catch (e) {
				// Once the exclusive callback started, rethrow as-is (illegal
				// transition, validation, storage, plain Error, etc.).
				if (entered_callback) throw e;
				if (e?.nozom_storage_error) throw e;
				throw storage_fail(__("Could not acquire checkout identity lock."), e);
			}
		}
		// Fallback: coarse localStorage lock with expiry.
		const now = Date.now();
		const raw = localStorage.getItem(LOCK_KEY);
		if (raw) {
			try {
				const parsed = JSON.parse(raw);
				if (parsed?.until && parsed.until > now) {
					throw storage_fail(__("Checkout identity is locked in another tab."));
				}
			} catch (e) {
				if (e?.nozom_storage_error) throw e;
			}
		}
		localStorage.setItem(LOCK_KEY, JSON.stringify({ until: now + 8000, at: now }));
		lock_depth += 1;
		try {
			return await fn();
		} finally {
			lock_depth -= 1;
			try {
				localStorage.removeItem(LOCK_KEY);
			} catch (e) {
				/* ignore */
			}
		}
	}

	function financial_fingerprint(doc) {
		if (!doc) return null;
		const items = (doc.items || [])
			.filter((r) => r.item_code && flt(r.qty) > 0)
			.map((r) => ({
				item_code: r.item_code,
				item_name: scrub(r.item_name),
				qty: flt(r.qty),
				uom: scrub(r.uom),
				stock_uom: scrub(r.stock_uom),
				conversion_factor: flt(r.conversion_factor) || 1,
				rate: flt(r.rate),
				amount: flt(r.amount),
				price_list_rate: flt(r.price_list_rate),
				discount_percentage: flt(r.discount_percentage),
				discount_amount: flt(r.discount_amount),
				net_rate: flt(r.net_rate),
				net_amount: flt(r.net_amount),
			}));
		const payments = (doc.payments || [])
			.filter((p) => Math.abs(flt(p.amount)) > 0.0000001)
			.map((p) => ({
				mode_of_payment: p.mode_of_payment,
				amount: flt(p.amount),
				account: scrub(p.account),
				type: scrub(p.type),
			}));
		const taxes = (doc.taxes || []).map((t) => ({
			charge_type: scrub(t.charge_type),
			account_head: scrub(t.account_head),
			rate: flt(t.rate),
			tax_amount: flt(t.tax_amount),
			included_in_print_rate: cint(t.included_in_print_rate),
		}));
		return {
			customer: scrub(doc.customer),
			net_total: flt(doc.net_total),
			total: flt(doc.total),
			grand_total: flt(doc.grand_total),
			rounded_total: flt(doc.rounded_total),
			total_taxes_and_charges: flt(doc.total_taxes_and_charges),
			discount_amount: flt(doc.discount_amount),
			additional_discount_percentage: flt(doc.additional_discount_percentage),
			apply_discount_on: scrub(doc.apply_discount_on) || null,
			paid_amount: flt(doc.paid_amount),
			change_amount: flt(doc.change_amount),
			outstanding_amount: flt(doc.outstanding_amount),
			currency: scrub(doc.currency),
			taxes_and_charges: scrub(doc.taxes_and_charges),
			items,
			payments,
			taxes,
		};
	}

	function fingerprints_match(a, b, eps = 0.0001) {
		if (!a || !b) return false;
		const num_keys = [
			"net_total",
			"total",
			"grand_total",
			"rounded_total",
			"total_taxes_and_charges",
			"discount_amount",
			"additional_discount_percentage",
			"paid_amount",
			"change_amount",
			"outstanding_amount",
		];
		for (const k of num_keys) {
			if (Math.abs(flt(a[k]) - flt(b[k])) > eps) return false;
		}
		if (scrub(a.customer) !== scrub(b.customer)) return false;
		if (scrub(a.apply_discount_on) !== scrub(b.apply_discount_on)) return false;
		if (scrub(a.currency) !== scrub(b.currency)) return false;
		try {
			if (JSON.stringify(a.items || []) !== JSON.stringify(b.items || [])) return false;
			if (JSON.stringify(a.payments || []) !== JSON.stringify(b.payments || [])) return false;
			if (JSON.stringify(a.taxes || []) !== JSON.stringify(b.taxes || [])) return false;
		} catch (e) {
			return false;
		}
		return true;
	}

	function scope_of(ctx = {}, doc = {}) {
		return {
			site: site_name(),
			user: scrub(ctx.user || frappe.session.user),
			company: scrub(ctx.company || doc.company),
			pos_profile: scrub(ctx.pos_profile || doc.pos_profile),
			pos_opening: scrub(ctx.pos_opening || doc.nozom_pos_opening_entry || ""),
			terminal_id: terminal_id(),
			invoice_doctype: scrub(doc.doctype || ctx.invoice_doctype || "POS Invoice"),
		};
	}

	function scope_authorized(scope) {
		return Boolean(
			scope &&
				scope.user &&
				scope.user !== "Guest" &&
				scope.company &&
				scope.pos_profile &&
				scope.site
		);
	}

	function scope_match(row, scope, { require_opening = false } = {}) {
		if (!row || !scope || !scope_authorized(scope)) return false;
		if (scrub(row.site) !== scrub(scope.site)) return false;
		if (scrub(row.user) !== scrub(scope.user)) return false;
		if (scrub(row.company) !== scrub(scope.company)) return false;
		if (scrub(row.pos_profile) !== scrub(scope.pos_profile)) return false;
		if (scrub(row.terminal_id) && scrub(row.terminal_id) !== scrub(scope.terminal_id)) {
			return false;
		}
		if (
			scrub(row.invoice_doctype) &&
			scrub(scope.invoice_doctype) &&
			scrub(row.invoice_doctype) !== scrub(scope.invoice_doctype)
		) {
			return false;
		}
		if (require_opening || scrub(row.pos_opening)) {
			if (scrub(row.pos_opening) !== scrub(scope.pos_opening)) return false;
		}
		return true;
	}

	function freeze_snapshot(doc, scope, fingerprint) {
		return {
			...fingerprint,
			schema_version: SCHEMA,
			pos_opening: scope.pos_opening,
			company: scope.company,
			pos_profile: scope.pos_profile,
			terminal_id: scope.terminal_id,
			invoice_doctype: scope.invoice_doctype,
			site: scope.site,
			user: scope.user,
			conversion_rate: flt(doc.conversion_rate) || 1,
			selling_price_list: scrub(doc.selling_price_list),
			customer_name: scrub(doc.customer_name),
			customer_address: scrub(doc.customer_address),
			shipping_address_name: scrub(doc.shipping_address_name),
			address_display: scrub(doc.address_display),
			shipping_address: scrub(doc.shipping_address),
			contact_mobile: scrub(doc.contact_mobile || doc.nozom_customer_phone_snapshot),
			nozom_address_title_snapshot: scrub(doc.nozom_address_title_snapshot),
			nozom_recipient_name_snapshot: scrub(doc.nozom_recipient_name_snapshot),
			nozom_customer_phone_snapshot: scrub(doc.nozom_customer_phone_snapshot),
			nozom_delivery_location_link_snapshot: scrub(doc.nozom_delivery_location_link_snapshot),
			nozom_fulfillment_method: scrub(doc.nozom_fulfillment_method),
			order_notes: scrub(doc.order_notes),
			nozom_order_number: scrub(doc.nozom_order_number),
			tax_category: scrub(doc.tax_category),
			base_net_total: flt(doc.base_net_total),
			base_total: flt(doc.base_total),
			base_grand_total: flt(doc.base_grand_total),
			base_total_taxes_and_charges: flt(doc.base_total_taxes_and_charges),
			base_paid_amount: flt(doc.base_paid_amount),
			base_change_amount: flt(doc.base_change_amount),
			rounding_adjustment: flt(doc.rounding_adjustment),
			base_rounding_adjustment: flt(doc.base_rounding_adjustment),
			disable_rounded_total: cint(doc.disable_rounded_total),
			set_warehouse: scrub(doc.set_warehouse),
			cart_revision: cint(doc._nozom_cart_revision) || 0,
			frozen_at: new Date().toISOString(),
		};
	}

	function apply_to_doc(doc, record) {
		if (!doc || !record) return;
		doc._nozom_local_uuid = record.local_uuid;
		doc.nozom_local_uuid = record.local_uuid;
		doc.nozom_idempotency_key = record.idempotency_key;
		// Never reassign a later opening onto a frozen identity.
		if (scrub(record.pos_opening)) {
			doc.nozom_pos_opening_entry = record.pos_opening;
		} else if (!scrub(doc.nozom_pos_opening_entry)) {
			doc.nozom_pos_opening_entry = scrub(doc.nozom_pos_opening_entry);
		}
	}

	async function load(local_uuid) {
		const id = attempt_id(local_uuid);
		try {
			return await db().get(STORE, id);
		} catch (e) {
			throw storage_fail(__("Could not read checkout identity."), e);
		}
	}

	function can_transition(from, to) {
		const allowed = TRANSITIONS[from];
		return Boolean(allowed && allowed.has(to));
	}

	/**
	 * Atomic outcome transition. Fail closed on illegal transition or storage error.
	 */
	async function transition(local_uuid, to_outcome, patch = {}) {
		if (!local_uuid) throw storage_fail(__("Checkout identity missing."));
		return with_cross_tab_lock(async () => {
			const id = attempt_id(local_uuid);
			try {
				const outcome = await db().atomic_update(STORE, id, (current) => {
					if (!current) {
						return { __abort: true, reason: "missing" };
					}
					if (!can_transition(current.outcome, to_outcome)) {
						return {
							__abort: true,
							reason: "illegal_transition",
							from: current.outcome,
							to: to_outcome,
						};
					}
					return {
						...current,
						...patch,
						outcome: to_outcome,
						updated_at: new Date().toISOString(),
					};
				});
				if (outcome?.__abort) {
					const err = new Error(
						__(
							"Illegal checkout identity transition from {0} to {1}.",
							[outcome.from || "?", to_outcome]
						)
					);
					err.nozom_application_error = true;
					err.nozom_local_validation = true;
					err.nozom_illegal_transition = true;
					err.nozom_checkout_attempt = outcome;
					throw err;
				}
				return outcome?.record || null;
			} catch (e) {
				if (e?.nozom_illegal_transition || e?.nozom_storage_error) throw e;
				throw storage_fail(__("Checkout identity transition failed."), e);
			}
		});
	}

	async function mark_dispatched(local_uuid, evidence = null) {
		const row = await transition(local_uuid, OUTCOME.DISPATCHED_UNKNOWN, {
			dispatch_started_at: new Date().toISOString(),
			transport_evidence: evidence || null,
		});
		if (!row || row.outcome !== OUTCOME.DISPATCHED_UNKNOWN) {
			throw storage_fail(__("Failed to durably mark checkout as dispatched."));
		}
		return row;
	}

	async function mark_confirmed_server(local_uuid, { doctype, name } = {}) {
		return transition(local_uuid, OUTCOME.CONFIRMED_SERVER, {
			server_doctype: doctype || null,
			server_name: name || null,
		});
	}

	async function mark_confirmed_offline(local_uuid, { local_receipt_no, tx_id } = {}) {
		const current = await load(local_uuid);
		if (!current) throw storage_fail(__("Checkout identity missing."));
		// PREPARED → CONFIRMED_OFFLINE (Case A) or DISPATCHED_UNKNOWN → CONFIRMED_OFFLINE
		// only when reconcile proves non-commit — callers must decide.
		if (
			current.outcome !== OUTCOME.PREPARED &&
			current.outcome !== OUTCOME.DISPATCHED_UNKNOWN
		) {
			const err = new Error(__("Cannot queue a confirmed or rejected checkout offline."));
			err.nozom_application_error = true;
			err.nozom_local_validation = true;
			throw err;
		}
		return transition(local_uuid, OUTCOME.CONFIRMED_OFFLINE, {
			local_receipt_no: local_receipt_no || null,
			tx_id: tx_id || null,
		});
	}

	async function mark_rejected(local_uuid, evidence = null) {
		const current = await load(local_uuid);
		if (!current) return null;
		if (
			current.outcome === OUTCOME.CONFIRMED_SERVER ||
			current.outcome === OUTCOME.CONFIRMED_OFFLINE
		) {
			return current;
		}
		return transition(local_uuid, OUTCOME.REJECTED, {
			transport_evidence: evidence || null,
		});
	}

	async function mark_unknown(local_uuid, evidence = null) {
		const current = await load(local_uuid);
		if (!current) throw storage_fail(__("Checkout identity missing."));
		if (current.outcome === OUTCOME.DISPATCHED_UNKNOWN) {
			return transition(local_uuid, OUTCOME.DISPATCHED_UNKNOWN, {
				transport_evidence: evidence || current.transport_evidence || null,
			});
		}
		if (current.outcome === OUTCOME.PREPARED) {
			return mark_dispatched(local_uuid, evidence);
		}
		return current;
	}

	/**
	 * Block blind submit/queue on DISPATCHED_UNKNOWN or CONFIRMED_*.
	 */
	function assert_may_commit(record, { allow_prepared = true } = {}) {
		if (!record) {
			const err = new Error(__("Checkout identity is required before commit."));
			err.nozom_application_error = true;
			err.nozom_local_validation = true;
			throw err;
		}
		if (record.outcome === OUTCOME.DISPATCHED_UNKNOWN) {
			const err = new Error(
				__(
					"A previous checkout attempt for this sale is still unverified. Resolve it before trying again."
				)
			);
			err.nozom_application_error = true;
			err.nozom_unknown_outcome = true;
			err.nozom_checkout_attempt = record;
			throw err;
		}
		if (
			record.outcome === OUTCOME.CONFIRMED_SERVER ||
			record.outcome === OUTCOME.CONFIRMED_OFFLINE
		) {
			const err = new Error(__("This sale was already completed. Start a new sale."));
			err.nozom_application_error = true;
			err.nozom_checkout_attempt = record;
			throw err;
		}
		if (record.outcome === OUTCOME.PREPARED && !allow_prepared) {
			const err = new Error(__("Checkout identity is not ready for this path."));
			err.nozom_application_error = true;
			err.nozom_local_validation = true;
			throw err;
		}
		return true;
	}

	async function ensure_for_checkout(frm, ctx = {}) {
		const doc = frm?.doc;
		if (!doc) throw new Error(__("No invoice document."));

		return with_cross_tab_lock(async () => {
			const scope = scope_of(ctx, doc);
			if (!scope_authorized(scope)) {
				throw new Error(__("Checkout identity scope is incomplete."));
			}
			if (!scrub(scope.pos_opening)) {
				throw new Error(__("POS Opening Entry is required before checkout."));
			}

			const fingerprint = financial_fingerprint(doc);
			const existing_uuid = scrub(doc._nozom_local_uuid || doc.nozom_local_uuid);

			if (existing_uuid) {
				let prior;
				try {
					prior = await load(existing_uuid);
				} catch (e) {
					throw e;
				}
				if (prior) {
					if (!scope_match(prior, scope, { require_opening: true })) {
						const err = new Error(
							__("Checkout identity scope mismatch. Cannot continue this sale.")
						);
						err.nozom_application_error = true;
						err.nozom_local_validation = true;
						throw err;
					}
					if (prior.outcome === OUTCOME.DISPATCHED_UNKNOWN) {
						assert_may_commit(prior);
					}
					if (
						prior.outcome === OUTCOME.CONFIRMED_SERVER ||
						prior.outcome === OUTCOME.CONFIRMED_OFFLINE
					) {
						assert_may_commit(prior);
					}
					if (prior.outcome === OUTCOME.PREPARED) {
						if (!fingerprints_match(prior.fingerprint, fingerprint)) {
							// Cashier edited after prepare — refresh immutable snapshot in place.
							const refreshed = {
								...prior,
								fingerprint,
								snapshot: freeze_snapshot(doc, scope, fingerprint),
								updated_at: new Date().toISOString(),
							};
							try {
								await db().put(STORE, refreshed);
							} catch (e) {
								throw storage_fail(__("Could not update checkout snapshot."), e);
							}
							apply_to_doc(doc, refreshed);
							return refreshed;
						}
						apply_to_doc(doc, prior);
						return prior;
					}
					if (prior.outcome === OUTCOME.REJECTED) {
						// Genuinely rejected + edited → mint fresh below.
						if (fingerprints_match(prior.fingerprint, fingerprint)) {
							const err = new Error(
								__("Correct the sale before retrying checkout.")
							);
							err.nozom_application_error = true;
							err.nozom_checkout_attempt = prior;
							throw err;
						}
						try {
							await transition(prior.local_uuid, OUTCOME.SUPERSEDED, {});
						} catch (e) {
							/* continue to mint */
						}
					}
				}
			}

			const local_uuid = uuid();
			const idempotency_key = build_idempotency_key(scope.pos_profile, local_uuid);
			const record = {
				id: attempt_id(local_uuid),
				schema_version: SCHEMA,
				local_uuid,
				idempotency_key,
				outcome: OUTCOME.PREPARED,
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
				fingerprint,
				snapshot: freeze_snapshot(doc, scope, fingerprint),
				...scope,
				dispatch_started_at: null,
				transport_evidence: null,
				server_doctype: null,
				server_name: null,
				local_receipt_no: null,
			};

			try {
				await db().put(STORE, record);
			} catch (e) {
				throw storage_fail(
					__("Could not persist checkout identity. Sale was not submitted."),
					e
				);
			}

			// Link identity onto the live cart document before any commit dispatch.
			apply_to_doc(doc, record);

			// Also persist into active cart snapshot when available.
			try {
				await nozom_pos.offline?.cart?.save?.(frm, {
					...ctx,
					local_uuid,
					idempotency_key,
				});
			} catch (e) {
				// Cart link failure must fail closed before commit — identity exists,
				// but without cart linkage recovery is weaker.
				throw storage_fail(__("Could not link checkout identity to the cart."), e);
			}

			return record;
		});
	}

	async function list_unresolved(scope = {}) {
		const auth = scope_of(scope, scope);
		if (!scope_authorized(auth)) return [];
		let rows = [];
		try {
			rows = (await db().get_all(STORE)) || [];
		} catch (e) {
			throw storage_fail(__("Could not list unresolved checkouts."), e);
		}
		return (rows || []).filter(
			(row) =>
				scope_match(row, auth, { require_opening: false }) &&
				(row.outcome === OUTCOME.DISPATCHED_UNKNOWN ||
					(row.outcome === OUTCOME.PREPARED && row.dispatch_started_at))
		);
	}

	async function count_unresolved(scope = {}) {
		const rows = await list_unresolved(scope);
		return rows.length;
	}

	function is_unresolved(record) {
		return (
			record &&
			(record.outcome === OUTCOME.DISPATCHED_UNKNOWN ||
				(record.outcome === OUTCOME.PREPARED && record.dispatch_started_at))
		);
	}

	/**
	 * Deep reconcile against server lookup — key alone is never success.
	 * not-found while DISPATCHED_UNKNOWN does NOT prove non-commit.
	 */
	function reconcile_server_hit(record, hit) {
		if (!record || !hit?.found) {
			return {
				ok: false,
				status: "NOT_FOUND",
				fail_closed: record?.outcome === OUTCOME.DISPATCHED_UNKNOWN,
				message: __(
					"Server has no matching invoice yet. Outcome remains unverified."
				),
			};
		}
		if (hit.collision) {
			return {
				ok: false,
				status: "COLLISION",
				fail_closed: true,
				message: __("Multiple invoices share this checkout identity."),
				hits: hit.hits,
			};
		}
		// Auth already enforced server-side; still verify opening/company/profile.
		if (scrub(hit.company) !== scrub(record.company)) {
			return { ok: false, status: "SCOPE_MISMATCH", fail_closed: true };
		}
		if (scrub(hit.pos_profile) !== scrub(record.pos_profile)) {
			return { ok: false, status: "SCOPE_MISMATCH", fail_closed: true };
		}
		if (
			scrub(record.pos_opening) &&
			scrub(hit.nozom_pos_opening_entry) &&
			scrub(hit.nozom_pos_opening_entry) !== scrub(record.pos_opening)
		) {
			return { ok: false, status: "OPENING_MISMATCH", fail_closed: true };
		}

		const snap = record.snapshot || record.fingerprint || {};
		const server_fp = {
			customer: scrub(hit.customer),
			net_total: flt(hit.net_total),
			grand_total: flt(hit.grand_total),
			rounded_total: flt(hit.rounded_total),
			total_taxes_and_charges: flt(hit.total_taxes_and_charges),
			paid_amount: flt(hit.paid_amount),
			outstanding_amount: flt(hit.outstanding_amount),
			discount_amount: flt(hit.discount_amount),
			additional_discount_percentage: flt(hit.additional_discount_percentage),
			apply_discount_on: scrub(hit.apply_discount_on) || scrub(snap.apply_discount_on),
			currency: scrub(hit.currency) || scrub(snap.currency),
			items: hit.items || snap.items,
			payments: hit.payments || snap.payments,
			taxes: hit.taxes || snap.taxes,
			total: flt(hit.total != null ? hit.total : snap.total),
			change_amount: flt(hit.change_amount != null ? hit.change_amount : snap.change_amount),
		};

		if (cint(hit.docstatus) === 1) {
			if (!fingerprints_match(snap, server_fp)) {
				// Allow items/payments from server when provided; if server omitted
				// child detail, compare header totals only.
				const header_ok =
					Math.abs(flt(snap.grand_total) - flt(server_fp.grand_total)) <= 0.0001 &&
					Math.abs(flt(snap.net_total) - flt(server_fp.net_total)) <= 0.0001 &&
					Math.abs(flt(snap.paid_amount) - flt(server_fp.paid_amount)) <= 0.0001 &&
					scrub(snap.customer) === scrub(server_fp.customer);
				if (!header_ok || (hit.items && hit.payments && !fingerprints_match(snap, server_fp))) {
					return {
						ok: false,
						status: "FINANCIAL_MISMATCH",
						fail_closed: true,
						message: __(
							"Existing server invoice does not match the frozen checkout snapshot."
						),
						doctype: hit.doctype,
						name: hit.name,
					};
				}
			}
			return {
				ok: true,
				status: "CONFIRMED_SERVER",
				doctype: hit.doctype,
				name: hit.name,
				docstatus: 1,
			};
		}

		if (cint(hit.docstatus) === 0) {
			return {
				ok: false,
				status: "EXISTING_DRAFT",
				fail_closed: true,
				doctype: hit.doctype,
				name: hit.name,
				message: __("An unsubmitted draft exists for this checkout identity."),
			};
		}

		return {
			ok: false,
			status: "EXISTING_CANCELLED",
			fail_closed: true,
			doctype: hit.doctype,
			name: hit.name,
		};
	}

	async function lookup_server(idempotency_key) {
		const key = scrub(idempotency_key);
		if (!key) return { found: false };
		return new Promise((resolve, reject) => {
			frappe.call({
				method: "nozom_pos.api.offline.find_by_checkout_identity",
				args: { idempotency_key: key },
				freeze: false,
				callback: (r) => {
					if (r?.exc) {
						const err = new Error(
							nozom_pos.offline?.request?.extract_frappe_error?.(r) ||
								__("Checkout identity lookup failed.")
						);
						err.nozom_application_error = true;
						err.responseJSON = r;
						reject(err);
						return;
					}
					resolve(r?.message || { found: false });
				},
				error: (r) => {
					const status = cint(r?.status || r?.xhr?.status || 0);
					if (status === 401 || status === 403) {
						const err = new Error(__("Not authorized to reconcile checkout identity."));
						err.nozom_application_error = true;
						err.nozom_auth_error = true;
						err.status = status;
						reject(err);
						return;
					}
					reject(r || { status: 0 });
				},
			});
		});
	}

	/**
	 * Reconcile one unresolved attempt. Fail closed until outcome known.
	 */
	async function reconcile_attempt(record, { controller } = {}) {
		if (!record || !is_unresolved(record)) {
			return { ok: false, status: "NOT_UNRESOLVED" };
		}
		let hit;
		try {
			hit = await lookup_server(record.idempotency_key);
		} catch (e) {
			return {
				ok: false,
				status: e?.nozom_auth_error ? "AUTH" : "LOOKUP_FAILED",
				fail_closed: true,
				error: e,
			};
		}
		const result = reconcile_server_hit(record, hit);
		if (result.ok && result.status === "CONFIRMED_SERVER") {
			await mark_confirmed_server(record.local_uuid, {
				doctype: result.doctype,
				name: result.name,
			});
			return result;
		}
		return result;
	}

	/**
	 * Run recovery after POS init / reconnect / reload.
	 * Includes unresolved attempts in pending-work signalling via return value.
	 */
	async function run_recovery(scope = {}, { controller } = {}) {
		const auth = scope_of(scope, scope);
		if (!scope_authorized(auth)) {
			return { ok: false, reason: "unauthorized_scope", unresolved: [] };
		}
		let unresolved = [];
		try {
			unresolved = await list_unresolved(auth);
		} catch (e) {
			return { ok: false, reason: "storage_error", error: e, unresolved: [] };
		}

		const results = [];
		for (const row of unresolved) {
			if (row.outcome !== OUTCOME.DISPATCHED_UNKNOWN) {
				results.push({ local_uuid: row.local_uuid, status: "SKIP_PREPARED" });
				continue;
			}
			if (!nozom_pos.offline?.network?.is_online?.()) {
				results.push({
					local_uuid: row.local_uuid,
					status: "OFFLINE_FAIL_CLOSED",
					fail_closed: true,
				});
				continue;
			}
			const r = await reconcile_attempt(row, { controller });
			results.push({ local_uuid: row.local_uuid, ...r });
		}
		return {
			ok: true,
			unresolved,
			results,
			pending_unresolved: results.filter((r) => r.fail_closed || r.status === "NOT_FOUND")
				.length,
		};
	}

	function snapshot_unchanged(record, doc) {
		if (!record?.snapshot || !doc) return false;
		return fingerprints_match(record.snapshot, financial_fingerprint(doc));
	}

	return {
		OUTCOME,
		STORE,
		SCHEMA,
		TRANSITIONS,
		uuid,
		terminal_id,
		build_idempotency_key,
		financial_fingerprint,
		fingerprints_match,
		with_cross_tab_lock,
		ensure_for_checkout,
		apply_to_doc,
		load,
		transition,
		can_transition,
		mark_dispatched,
		mark_confirmed_server,
		mark_confirmed_offline,
		mark_rejected,
		mark_unknown,
		assert_may_commit,
		list_unresolved,
		count_unresolved,
		is_unresolved,
		reconcile_server_hit,
		reconcile_attempt,
		lookup_server,
		run_recovery,
		snapshot_unchanged,
		scope_of,
		scope_match,
		scope_authorized,
		freeze_snapshot,
	};
})();

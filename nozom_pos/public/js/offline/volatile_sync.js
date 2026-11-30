frappe.provide("nozom_pos.offline");

/**
 * Stage 17/19 — volatile stock/finance init + post-invoice refresh.
 * Never treats draft save as posting. Invoice success survives refresh failure.
 * Refresh states: in_flight | completed | retryable (never permanent on failure).
 */
nozom_pos.offline.volatile_sync = (() => {
	const REFRESH_META_STORE = "config";
	const STOCK_CHUNK = 200;
	const FINANCE_CHUNK = 100;

	/** @type {Map<string, {state: string, at: number, reason?: string}>} */
	const refresh_states = new Map();
	const counters = {
		init_calls: 0,
		invoice_refreshes: 0,
		refresh_failures: 0,
		duplicates_skipped: 0,
		offline_pending: 0,
		rpc_calls: 0,
		retries: 0,
		deferred_reconciles_skipped: 0,
	};

	function reset_counters() {
		Object.keys(counters).forEach((k) => {
			counters[k] = 0;
		});
		nozom_pos.offline.volatile_stock?.reset_counters?.();
		nozom_pos.offline.volatile_finance?.reset_counters?.();
	}

	function get_counters() {
		return {
			...counters,
			stock: nozom_pos.offline.volatile_stock?.get_counters?.() || {},
			finance: nozom_pos.offline.volatile_finance?.get_counters?.() || {},
		};
	}

	function call(method, args) {
		counters.rpc_calls += 1;
		const request = window.nozom_pos?.offline?.request;
		if (request?.call) {
			return request.call({ method, args, timeout_ms: 20000, timeout_label: "volatile" });
		}
		return frappe.call({ method, args, freeze: false });
	}

	function parts_from_controller(controller) {
		const settings = controller?.settings || {};
		return {
			site: frappe.boot?.sitename || window.location?.hostname || "",
			user: frappe.session?.user || "",
			company: controller?.company || settings.company || "",
			pos_profile: controller?.pos_profile || settings.name || "",
			warehouse: settings.warehouse || "",
			currency: settings.currency || controller?.frm?.doc?.currency || "",
		};
	}

	function refresh_key({ site, user, company, pos_profile, doctype, invoice_name }) {
		return ["vref", site, user, company, pos_profile, doctype || "POS Invoice", invoice_name]
			.map((p) => encodeURIComponent(String(p ?? "")))
			.join("!");
	}

	async function persist_refresh_state(key, entry) {
		refresh_states.set(key, entry);
		try {
			await nozom_pos.offline.db.put(REFRESH_META_STORE, {
				id: key,
				type: "volatile_refresh",
				...entry,
				updated_at: new Date().toISOString(),
			});
		} catch (e) {
			/* IDB optional for in-memory recovery within session */
		}
	}

	async function load_refresh_state(key) {
		if (refresh_states.has(key)) return refresh_states.get(key);
		try {
			const row = await nozom_pos.offline.db.get(REFRESH_META_STORE, key);
			if (row?.state) {
				const entry = { state: row.state, at: row.at || 0, reason: row.reason };
				refresh_states.set(key, entry);
				return entry;
			}
		} catch (e) {
			/* ignore */
		}
		return null;
	}

	function collect_stock_item_codes(explicit = []) {
		if (explicit?.length) {
			return [...new Set(explicit.map(cstr).filter(Boolean))];
		}
		const active = nozom_pos.offline.memory_catalog?.get_active?.();
		if (!active) return [];
		const codes = new Set();
		if (active.by_code instanceof Map) {
			for (const [code, rows] of active.by_code.entries()) {
				const sample = Array.isArray(rows) ? rows[0] : rows;
				if (sample && cint(sample.is_stock_item) === 0) continue;
				if (code) codes.add(code);
			}
		} else if (Array.isArray(active.ordered)) {
			for (const row of active.ordered) {
				if (!row?.item_code) continue;
				if (cint(row.is_stock_item) === 0) continue;
				codes.add(row.item_code);
			}
		}
		return [...codes];
	}

	function collect_necessary_customers(controller, explicit = []) {
		if (explicit?.length) {
			return [...new Set(explicit.map(cstr).filter(Boolean))];
		}
		const needed = new Set();
		const settings = controller?.settings || {};
		const doc = controller?.frm?.doc || {};
		[settings.customer, doc.customer, settings.custom_customer].forEach((c) => {
			if (c) needed.add(cstr(c));
		});
		const finance = nozom_pos.offline.volatile_finance;
		if (finance?._memory) {
			for (const rec of finance._memory().values()) {
				if (rec?.customer && (flt(rec.pending_effect_amount) || rec.stale)) {
					needed.add(cstr(rec.customer));
				}
			}
		}
		return [...needed].filter(Boolean);
	}

	function cstr(v) {
		return v == null ? "" : String(v);
	}

	async function fetch_stock_all(parts, codes) {
		const all_items = [];
		let observed_at = null;
		for (let i = 0; i < codes.length; i += STOCK_CHUNK) {
			const chunk = codes.slice(i, i + STOCK_CHUNK);
			const r = await call("nozom_pos.api.volatile.get_stock_batch", {
				pos_profile: parts.pos_profile,
				item_codes: chunk,
				warehouse: parts.warehouse,
			});
			const msg = r.message || r;
			if (msg.truncated) {
				throw new Error("stock_batch_truncated");
			}
			observed_at = msg.observed_at || observed_at;
			all_items.push(...(msg.items || []));
		}
		return { items: all_items, observed_at };
	}

	async function fetch_finance_all(parts, customers) {
		const all = [];
		let observed_at = null;
		for (let i = 0; i < customers.length; i += FINANCE_CHUNK) {
			const chunk = customers.slice(i, i + FINANCE_CHUNK);
			const r = await call("nozom_pos.api.volatile.get_customer_financials_batch", {
				pos_profile: parts.pos_profile,
				customers: chunk,
			});
			const msg = r.message || r;
			if (msg.truncated) {
				throw new Error("finance_batch_truncated");
			}
			observed_at = msg.observed_at || observed_at;
			all.push(...(msg.customers || []));
		}
		return { customers: all, observed_at };
	}

	async function ensure_initialized(controller, { item_codes = [], customers = [] } = {}) {
		counters.init_calls += 1;
		const parts = parts_from_controller(controller);
		const stock = nozom_pos.offline.volatile_stock;
		const finance = nozom_pos.offline.volatile_finance;
		await Promise.all([stock.load_from_idb(parts), finance.load_from_idb(parts)]);

		if (!nozom_pos.offline.network?.is_online?.()) {
			return { ok: true, offline: true, stock_count: stock._memory().size };
		}

		const codes = collect_stock_item_codes(item_codes);
		const custs = collect_necessary_customers(controller, customers);

		try {
			if (codes.length) {
				const msg = await fetch_stock_all(parts, codes);
				await stock.apply_server_rows(msg.items || [], parts, {
					observed_at: msg.observed_at,
					source: "init",
				});
			}
			if (custs.length) {
				const msg = await fetch_finance_all(parts, custs);
				await finance.apply_server_rows(msg.customers || [], parts, {
					observed_at: msg.observed_at,
					source: "init",
				});
			}
			return {
				ok: true,
				offline: false,
				stock_requested: codes.length,
				finance_requested: custs.length,
			};
		} catch (e) {
			counters.refresh_failures += 1;
			return { ok: false, error: String(e.message || e) };
		}
	}

	async function refresh_after_invoice({
		controller,
		invoice_name,
		doctype = "POS Invoice",
		local_invoice_id = null,
	}) {
		if (!invoice_name && !local_invoice_id) return { ok: false, reason: "no_invoice" };
		const parts = parts_from_controller(controller);
		const key = refresh_key({
			...parts,
			doctype,
			invoice_name: invoice_name || local_invoice_id,
		});
		const existing = await load_refresh_state(key);
		if (existing?.state === "completed") {
			counters.duplicates_skipped += 1;
			return { ok: true, duplicate: true, state: "completed" };
		}
		if (existing?.state === "in_flight") {
			counters.duplicates_skipped += 1;
			return { ok: true, duplicate: true, state: "in_flight" };
		}
		if (existing?.state === "retryable") {
			counters.retries += 1;
		}

		const stock = nozom_pos.offline.volatile_stock;
		await persist_refresh_state(key, { state: "in_flight", at: Date.now() });
		counters.invoice_refreshes += 1;

		try {
			if (!invoice_name || !nozom_pos.offline.network?.is_online?.()) {
				await persist_refresh_state(key, {
					state: "retryable",
					at: Date.now(),
					reason: "offline_deferred",
				});
				return { ok: true, deferred: true, state: "retryable" };
			}

			const r = await call("nozom_pos.api.volatile.refresh_after_invoice", {
				pos_profile: parts.pos_profile,
				invoice_name,
				doctype,
			});
			const msg = r.message || r;
			if (!msg.ok) {
				if (msg.reason === "not_submitted") {
					await persist_refresh_state(key, {
						state: "retryable",
						at: Date.now(),
						reason: "draft",
					});
					return { ok: true, skipped: "draft", state: "retryable" };
				}
				throw new Error(msg.reason || "refresh_failed");
			}

			if (msg.stock?.items) {
				await stock.apply_server_rows(msg.stock.items, parts, {
					observed_at: msg.observed_at,
					source: "invoice",
					posting_deferred: Boolean(msg.stock_posting_deferred),
				});
			}
			if (msg.extra_warehouse_stock?.length) {
				for (const row of msg.extra_warehouse_stock) {
					await stock.apply_server_rows(
						[row],
						{ ...parts, warehouse: row.warehouse },
						{
							observed_at: msg.observed_at,
							source: "invoice_extra_wh",
							posting_deferred: Boolean(msg.stock_posting_deferred),
						}
					);
				}
			}
			if (msg.financials?.customers) {
				await nozom_pos.offline.volatile_finance.apply_server_rows(
					msg.financials.customers,
					parts,
					{
						observed_at: msg.observed_at,
						source: "invoice",
						posting_deferred: Boolean(msg.accounting_posting_deferred),
					}
				);
			}

			const stock_deferred = Boolean(msg.stock_posting_deferred);
			const acct_deferred = Boolean(msg.accounting_posting_deferred);

			if (stock_deferred || acct_deferred) {
				counters.deferred_reconciles_skipped += 1;
				if (local_invoice_id) {
					await stock.promote_effects_server_accepted?.(local_invoice_id, parts);
					await nozom_pos.offline.volatile_finance.promote_effects_server_accepted?.(
						local_invoice_id,
						parts
					);
				}
				await stock.promote_effects_server_accepted?.(invoice_name, parts);
				await nozom_pos.offline.volatile_finance.promote_effects_server_accepted?.(
					invoice_name,
					parts
				);
			} else {
				if (local_invoice_id) {
					await stock.reconcile_invoice(local_invoice_id, parts, {
						posting_confirmed: true,
					});
					await nozom_pos.offline.volatile_finance.reconcile_invoice(local_invoice_id, parts, {
						posting_confirmed: true,
					});
				}
				await stock.reconcile_invoice(invoice_name, parts, { posting_confirmed: true });
				await nozom_pos.offline.volatile_finance.reconcile_invoice(invoice_name, parts, {
					posting_confirmed: true,
				});
			}

			await persist_refresh_state(key, { state: "completed", at: Date.now() });
			refresh_ui(controller, msg);
			return { ok: true, message: msg, state: "completed" };
		} catch (e) {
			counters.refresh_failures += 1;
			await persist_refresh_state(key, {
				state: "retryable",
				at: Date.now(),
				reason: String(e.message || e),
			});
			const codes = (controller?.frm?.doc?.items || []).map((i) => i.item_code).filter(Boolean);
			const customer = controller?.frm?.doc?.customer;
			await stock.mark_stale(codes, parts, "refresh_failed");
			if (customer) {
				await nozom_pos.offline.volatile_finance.mark_stale([customer], parts, "refresh_failed");
			}
			// Never resubmit invoice — read-only refresh failure only.
			return { ok: false, invoice_ok: true, error: String(e.message || e), state: "retryable" };
		}
	}

	async function record_offline_sale({ controller, local_invoice_id, doc }) {
		if (!local_invoice_id || !doc) return;
		counters.offline_pending += 1;
		const parts = parts_from_controller(controller);
		const stock = nozom_pos.offline.volatile_stock;
		const finance = nozom_pos.offline.volatile_finance;

		// Aggregate by item + warehouse before applying one invoice effect.
		const aggregates = new Map();
		for (const row of doc.items || []) {
			if (!row?.item_code) continue;
			if (cint(row.is_stock_item) === 0) continue;
			let stock_qty = flt(row.stock_qty);
			if (!stock_qty) {
				const cf = flt(row.conversion_factor);
				const qty = flt(row.qty);
				if (cf > 0 && qty) {
					stock_qty = qty * cf;
				}
			}
			if (!stock_qty || !isFinite(stock_qty)) continue;
			const wh = row.warehouse || parts.warehouse || "";
			const key = `${row.item_code}::${wh}`;
			const prev = aggregates.get(key) || { item_code: row.item_code, warehouse: wh, stock_qty: 0 };
			prev.stock_qty += stock_qty;
			aggregates.set(key, prev);
		}

		for (const agg of aggregates.values()) {
			await stock.apply_pending_effect({
				item_code: agg.item_code,
				stock_qty_delta: -Math.abs(agg.stock_qty),
				invoice_id: local_invoice_id,
				parts_in: { ...parts, warehouse: agg.warehouse },
				effect_kind: "local_queued",
			});
		}

		if (doc.customer && flt(doc.outstanding_amount) > 0) {
			await finance.apply_pending_effect({
				customer: doc.customer,
				amount_delta: flt(doc.outstanding_amount),
				invoice_id: local_invoice_id,
				parts_in: parts,
				effect_kind: "local_queued",
			});
		}
		refresh_ui(controller, { customer: doc.customer });
	}

	function refresh_ui(controller, msg = {}) {
		try {
			const selector = controller?.item_selector;
			if (selector?.filter_items) {
				selector.filter_items({ search_term: selector.search_field?.get_value?.() || "" });
			}
			const cart = controller?.cart;
			if (cart && msg.customer && cart.customer_info?.customer === msg.customer) {
				const fin = nozom_pos.offline.volatile_finance.get(
					msg.customer,
					parts_from_controller(controller)
				);
				if (fin && cart.$customer_section) {
					const status = fin.is_stale
						? __("Stale")
						: fin.is_estimated
							? __("Estimated")
							: "";
					cart.$customer_section.find(".nz-customer-finance-status").remove();
					if (status) {
						cart.$customer_section.append(
							`<div class="nz-customer-finance-status text-muted" style="font-size:11px;">${status}</div>`
						);
					}
				}
			}
		} catch (e) {
			console.warn("NOZOM POS volatile UI refresh:", e);
		}
	}

	return {
		reset_counters,
		get_counters,
		ensure_initialized,
		refresh_after_invoice,
		record_offline_sale,
		refresh_ui,
		refresh_key,
		collect_stock_item_codes,
		collect_necessary_customers,
		_refresh_states: refresh_states,
	};
})();

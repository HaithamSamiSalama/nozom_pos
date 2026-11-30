frappe.provide("nozom_pos.offline");

/**
 * Stage 17/35 — volatile stock observations (separate from immutable catalog masters).
 * Authoritative baseline = last confirmed available-for-sale qty (stock UOM):
 * Bin.actual − reserved_stock − POS reserved. Pending offline effects are estimated
 * separately and never overwrite the baseline (no double-deduct after sync).
 */
nozom_pos.offline.volatile_stock = (() => {
	const STORE = "volatile_stock";
	let memory = new Map(); // key -> record
	const counters = {
		loads: 0,
		refreshes: 0,
		pending_applies: 0,
		reconciles: 0,
		stale_marks: 0,
		idb_writes: 0,
	};
	const in_flight_invoice = new Set();

	function reset_counters() {
		Object.keys(counters).forEach((k) => {
			counters[k] = 0;
		});
	}
	function get_counters() {
		return { ...counters };
	}

	function encode_part(value) {
		return encodeURIComponent(String(value ?? "")).replace(/[!'()*]/g, (c) =>
			`%${c.charCodeAt(0).toString(16).toUpperCase()}`
		);
	}

	function scope_parts({ site, user, company, pos_profile, warehouse } = {}) {
		const settings = window.cur_pos?.settings || {};
		return {
			site: site || frappe.boot?.sitename || window.location?.hostname || "",
			user: user || frappe.session?.user || "",
			company: company || window.cur_pos?.company || settings.company || "",
			pos_profile: pos_profile || window.cur_pos?.pos_profile || settings.name || "",
			warehouse: warehouse || settings.warehouse || "",
		};
	}

	function record_id(parts, item_code) {
		return [
			"vstk",
			encode_part(parts.site),
			encode_part(parts.user),
			encode_part(parts.company),
			encode_part(parts.pos_profile),
			encode_part(parts.warehouse),
			encode_part(item_code),
		].join("!");
	}

	function project(rec) {
		if (!rec) return null;
		const baseline = flt(rec.server_actual_qty);
		const pending = flt(rec.pending_effect_qty);
		return {
			...rec,
			estimated_qty: baseline + pending,
			is_estimated: Math.abs(pending) > 0.0000001,
			is_stale: Boolean(rec.stale),
		};
	}

	function get(item_code, parts_in) {
		const parts = scope_parts(parts_in);
		const id = record_id(parts, item_code);
		return project(memory.get(id) || null);
	}

	function displayed_qty(item_code, conversion_factor, parts_in) {
		const row = get(item_code, parts_in);
		if (!row) return null;
		const cf = flt(conversion_factor);
		const stock_qty = row.is_estimated ? row.estimated_qty : row.server_actual_qty;
		if (!cf || cf <= 0) return stock_qty;
		return flt(stock_qty / cf);
	}

	async function persist(rec) {
		counters.idb_writes += 1;
		memory.set(rec.id, rec);
		await nozom_pos.offline.db.put(STORE, rec);
		return project(rec);
	}

	async function apply_server_rows(
		rows,
		parts_in,
		{ observed_at, source, posting_deferred = false } = {}
	) {
		const parts = scope_parts(parts_in);
		const out = [];
		for (const row of rows || []) {
			const item_code = row.item_code;
			if (!item_code) continue;
			const id = record_id(parts, item_code);
			const prev = memory.get(id) || {};
			const incoming_ts = Date.parse(observed_at || row.observed_at || "") || Date.now();
			const prev_ts = Date.parse(prev.server_observed_at || "") || 0;
			if (prev_ts && incoming_ts < prev_ts) {
				// Protect against older responses overwriting newer state.
				out.push(project(prev));
				continue;
			}
			const available =
				row.available_qty != null ? flt(row.available_qty) : flt(row.actual_qty);
			const rec = {
				id,
				type: "volatile_stock",
				...parts,
				item_code,
				// Baseline = available-for-sale (incl. server reservations).
				server_actual_qty: available,
				bin_actual_qty:
					row.bin_actual_qty != null ? flt(row.bin_actual_qty) : available,
				reserved_qty: flt(row.reserved_qty),
				pos_reserved_qty: flt(row.pos_reserved_qty),
				stock_uom: row.stock_uom || prev.stock_uom || "",
				server_modified: row.server_modified || "",
				server_observed_at: observed_at || row.observed_at || new Date().toISOString(),
				is_stock_item: cint(row.is_stock_item ?? prev.is_stock_item ?? 1),
				// Keep pending when posting is deferred — Bin may not include the sale yet.
				pending_effect_qty: flt(prev.pending_effect_qty),
				pending_by_invoice: { ...(prev.pending_by_invoice || {}) },
				pending_kind_by_invoice: { ...(prev.pending_kind_by_invoice || {}) },
				stale: Boolean(posting_deferred && flt(prev.pending_effect_qty)),
				verification_status: posting_deferred ? "observation_unposted" : "confirmed",
				source: source || "server",
				updated_at: new Date().toISOString(),
			};
			out.push(await persist(rec));
		}
		counters.refreshes += 1;
		return out;
	}

	async function apply_pending_effect({
		item_code,
		stock_qty_delta,
		invoice_id,
		parts_in,
		effect_kind = "local_queued",
	}) {
		if (!item_code || !invoice_id) return null;
		const parts = scope_parts(parts_in);
		const id = record_id(parts, item_code);
		const prev = memory.get(id) || {
			id,
			type: "volatile_stock",
			...parts,
			item_code,
			server_actual_qty: 0,
			pending_effect_qty: 0,
			pending_by_invoice: {},
			pending_kind_by_invoice: {},
			stale: true,
			verification_status: "estimated",
		};
		const pending_map = { ...(prev.pending_by_invoice || {}) };
		const kind_map = { ...(prev.pending_kind_by_invoice || {}) };
		if (pending_map[invoice_id] != null) {
			// Duplicate offline event for same invoice — ignore.
			return project(prev);
		}
		pending_map[invoice_id] = flt(stock_qty_delta);
		kind_map[invoice_id] = effect_kind || "local_queued";
		const rec = {
			...prev,
			pending_by_invoice: pending_map,
			pending_kind_by_invoice: kind_map,
			pending_effect_qty: Object.values(pending_map).reduce((s, v) => s + flt(v), 0),
			verification_status: "estimated",
			updated_at: new Date().toISOString(),
		};
		counters.pending_applies += 1;
		return persist(rec);
	}

	async function promote_effects_server_accepted(invoice_id, parts_in) {
		if (!invoice_id) return;
		const parts = scope_parts(parts_in);
		for (const prev of memory.values()) {
			if (prev.pos_profile !== parts.pos_profile) continue;
			if (parts.warehouse && prev.warehouse && prev.warehouse !== parts.warehouse) continue;
			if (prev.user && prev.user !== parts.user) continue;
			const map = prev.pending_by_invoice || {};
			if (map[invoice_id] == null) continue;
			const kind_map = { ...(prev.pending_kind_by_invoice || {}) };
			kind_map[invoice_id] = "server_accepted_unposted";
			await persist({
				...prev,
				pending_kind_by_invoice: kind_map,
				verification_status: "estimated",
				updated_at: new Date().toISOString(),
			});
		}
	}

	async function reconcile_invoice(invoice_id, parts_in, { posting_confirmed = false } = {}) {
		if (!invoice_id) return;
		// Only clear pending when authoritative posting is confirmed.
		if (!posting_confirmed) return;
		const parts = scope_parts(parts_in);
		for (const prev of memory.values()) {
			if (prev.pos_profile !== parts.pos_profile) continue;
			if (parts.warehouse && prev.warehouse && prev.warehouse !== parts.warehouse) continue;
			if (prev.user && prev.user !== parts.user) continue;
			const map = { ...(prev.pending_by_invoice || {}) };
			if (map[invoice_id] == null) continue;
			delete map[invoice_id];
			const kind_map = { ...(prev.pending_kind_by_invoice || {}) };
			delete kind_map[invoice_id];
			const rec = {
				...prev,
				pending_by_invoice: map,
				pending_kind_by_invoice: kind_map,
				pending_effect_qty: Object.values(map).reduce((s, v) => s + flt(v), 0),
				verification_status: Object.keys(map).length ? "estimated" : "confirmed",
				updated_at: new Date().toISOString(),
			};
			await persist(rec);
			counters.reconciles += 1;
		}
	}

	async function mark_stale(item_codes, parts_in, reason) {
		const parts = scope_parts(parts_in);
		for (const code of item_codes || []) {
			const id = record_id(parts, code);
			const prev = memory.get(id);
			if (!prev) {
				await persist({
					id,
					type: "volatile_stock",
					...parts,
					item_code: code,
					server_actual_qty: 0,
					pending_effect_qty: 0,
					pending_by_invoice: {},
					stale: true,
					verification_status: "stale",
					stale_reason: reason || "refresh_failed",
					updated_at: new Date().toISOString(),
				});
			} else {
				await persist({
					...prev,
					stale: true,
					verification_status: "stale",
					stale_reason: reason || "refresh_failed",
					updated_at: new Date().toISOString(),
				});
			}
			counters.stale_marks += 1;
		}
	}

	async function load_from_idb(parts_in) {
		const parts = scope_parts(parts_in);
		const all = await nozom_pos.offline.db.get_all(STORE);
		memory = new Map();
		for (const row of all || []) {
			if (row.pos_profile !== parts.pos_profile) continue;
			if (row.warehouse && parts.warehouse && row.warehouse !== parts.warehouse) continue;
			if (row.user && row.user !== parts.user) continue;
			if (row.company && row.company !== parts.company) continue;
			if (row.site && row.site !== parts.site) continue;
			memory.set(row.id, row);
		}
		counters.loads += 1;
		return memory.size;
	}

	function remember_invoice_event(invoice_name) {
		if (!invoice_name) return false;
		if (in_flight_invoice.has(invoice_name)) return false;
		in_flight_invoice.add(invoice_name);
		return true;
	}

	function release_invoice_event(invoice_name) {
		if (invoice_name) in_flight_invoice.delete(invoice_name);
	}

	function overlay_catalog_qty(items, parts_in) {
		return (items || []).map((item) => {
			const vol = get(item.item_code, parts_in);
			if (!vol) return item;
			const cf = flt(item.conversion_factor) > 0 ? flt(item.conversion_factor) : 1;
			const stock = vol.is_estimated ? vol.estimated_qty : vol.server_actual_qty;
			return {
				...item,
				actual_qty: flt(stock / cf),
				_stock_status: vol.is_stale ? "stale" : vol.is_estimated ? "estimated" : "confirmed",
			};
		});
	}

	function has_observations() {
		return memory.size > 0;
	}

	/**
	 * Local offline stock gate (stock UOM qty_needed).
	 * Uses estimated_qty when pending offline sales exist; never double-counts.
	 */
	function check_local_availability({
		item_code,
		stock_qty_needed,
		warehouse,
		allow_negative_stock = false,
		is_stock_item = 1,
		parts_in = null,
	} = {}) {
		if (allow_negative_stock) {
			return { ok: true, skipped: "negative_allowed" };
		}
		if (!cint(is_stock_item)) {
			return { ok: true, skipped: "non_stock" };
		}
		if (!item_code) {
			return { ok: false, reason: "missing_item", available: 0 };
		}
		const parts = scope_parts({ ...(parts_in || {}), warehouse: warehouse || parts_in?.warehouse });
		const vol = get(item_code, parts);
		if (!vol) {
			return {
				ok: false,
				reason: "no_stock_data",
				available: 0,
				message: __("Stock data is not ready for offline selling."),
			};
		}
		const available = vol.is_estimated ? flt(vol.estimated_qty) : flt(vol.server_actual_qty);
		const needed = flt(stock_qty_needed);
		if (!(available > 0)) {
			return {
				ok: false,
				reason: "not_available",
				available,
				message: __("Item Code: {0} is not available under warehouse {1}.", [
					item_code,
					parts.warehouse || warehouse || "",
				]),
			};
		}
		if (available < needed) {
			return {
				ok: false,
				reason: "insufficient",
				available,
				message: __(
					"Stock quantity not enough for Item Code: {0} under warehouse {1}. Available quantity {2} {3}.",
					[
						item_code,
						parts.warehouse || warehouse || "",
						cstr(available),
						vol.stock_uom || "",
					]
				),
			};
		}
		return { ok: true, available };
	}

	return {
		STORE,
		reset_counters,
		get_counters,
		scope_parts,
		record_id,
		get,
		displayed_qty,
		apply_server_rows,
		apply_pending_effect,
		promote_effects_server_accepted,
		reconcile_invoice,
		mark_stale,
		load_from_idb,
		remember_invoice_event,
		release_invoice_event,
		overlay_catalog_qty,
		has_observations,
		check_local_availability,
		_memory: () => memory,
	};
})();

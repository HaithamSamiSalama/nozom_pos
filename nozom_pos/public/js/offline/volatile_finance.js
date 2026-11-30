frappe.provide("nozom_pos.offline");

/**
 * Stage 17 — customer financial volatile store (separate from customer masters).
 * Uses ERPNext outstanding/credit-limit semantics via server batch API.
 */
nozom_pos.offline.volatile_finance = (() => {
	const STORE = "volatile_finance";
	let memory = new Map();
	const counters = {
		loads: 0,
		refreshes: 0,
		pending_applies: 0,
		reconciles: 0,
		stale_marks: 0,
		idb_writes: 0,
	};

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

	function scope_parts({ site, user, company, pos_profile, currency } = {}) {
		const settings = window.cur_pos?.settings || {};
		return {
			site: site || frappe.boot?.sitename || window.location?.hostname || "",
			user: user || frappe.session?.user || "",
			company: company || window.cur_pos?.company || settings.company || "",
			pos_profile: pos_profile || window.cur_pos?.pos_profile || settings.name || "",
			currency: currency || settings.currency || "",
		};
	}

	function record_id(parts, customer) {
		return [
			"vfin",
			encode_part(parts.site),
			encode_part(parts.user),
			encode_part(parts.company),
			encode_part(parts.pos_profile),
			encode_part(customer),
			encode_part(parts.currency || ""),
		].join("!");
	}

	function project(rec) {
		if (!rec) return null;
		const outstanding = flt(rec.server_outstanding);
		const pending = flt(rec.pending_effect_amount);
		const credit_limit = rec.server_credit_limit;
		const estimated_outstanding = outstanding + pending;
		let available = null;
		if (credit_limit != null && flt(credit_limit) > 0) {
			available = flt(credit_limit) - (rec.is_estimated ? estimated_outstanding : outstanding);
		}
		return {
			...rec,
			outstanding_amount: outstanding,
			estimated_outstanding,
			available_credit: available,
			is_estimated: Math.abs(pending) > 0.0000001,
			is_stale: Boolean(rec.stale),
		};
	}

	function get(customer, parts_in) {
		const parts = scope_parts(parts_in);
		return project(memory.get(record_id(parts, customer)) || null);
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
			const customer = row.customer;
			if (!customer) continue;
			// Failed/unknown observations must not become authoritative zeros.
			if (row.observation_ok === false) {
				await mark_stale([customer], parts, "observation_failed");
				continue;
			}
			if (row.outstanding_amount == null && row.credit_limit == null) {
				await mark_stale([customer], parts, "observation_incomplete");
				continue;
			}
			const id = record_id({ ...parts, currency: row.currency || parts.currency }, customer);
			const prev = memory.get(id) || {};
			const incoming_ts = Date.parse(observed_at || row.observed_at || "") || Date.now();
			const prev_ts = Date.parse(prev.server_observed_at || "") || 0;
			if (prev_ts && incoming_ts < prev_ts) {
				out.push(project(prev));
				continue;
			}
			const rec = {
				id,
				type: "volatile_finance",
				...parts,
				currency: row.currency || parts.currency,
				customer,
				server_outstanding: row.outstanding_amount,
				server_credit_limit: row.credit_limit,
				server_available_credit: row.available_credit,
				balance_kind: row.balance_kind || "customer_outstanding",
				server_observed_at: observed_at || row.observed_at || new Date().toISOString(),
				pending_effect_amount: flt(prev.pending_effect_amount),
				pending_by_invoice: { ...(prev.pending_by_invoice || {}) },
				pending_kind_by_invoice: { ...(prev.pending_kind_by_invoice || {}) },
				stale: Boolean(posting_deferred && flt(prev.pending_effect_amount)),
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
		customer,
		amount_delta,
		invoice_id,
		parts_in,
		effect_kind = "local_queued",
	}) {
		if (!customer || !invoice_id) return null;
		const parts = scope_parts(parts_in);
		const id = record_id(parts, customer);
		const prev = memory.get(id) || {
			id,
			type: "volatile_finance",
			...parts,
			customer,
			server_outstanding: null,
			pending_effect_amount: 0,
			pending_by_invoice: {},
			pending_kind_by_invoice: {},
			stale: true,
			verification_status: "estimated",
		};
		const map = { ...(prev.pending_by_invoice || {}) };
		const kind_map = { ...(prev.pending_kind_by_invoice || {}) };
		if (map[invoice_id] != null) return project(prev);
		map[invoice_id] = flt(amount_delta);
		kind_map[invoice_id] = effect_kind || "local_queued";
		const rec = {
			...prev,
			pending_by_invoice: map,
			pending_kind_by_invoice: kind_map,
			pending_effect_amount: Object.values(map).reduce((s, v) => s + flt(v), 0),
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
		if (!posting_confirmed) return;
		const parts = scope_parts(parts_in);
		for (const prev of memory.values()) {
			if (prev.pos_profile !== parts.pos_profile) continue;
			if (prev.user && prev.user !== parts.user) continue;
			const map = { ...(prev.pending_by_invoice || {}) };
			if (map[invoice_id] == null) continue;
			delete map[invoice_id];
			const kind_map = { ...(prev.pending_kind_by_invoice || {}) };
			delete kind_map[invoice_id];
			await persist({
				...prev,
				pending_by_invoice: map,
				pending_kind_by_invoice: kind_map,
				pending_effect_amount: Object.values(map).reduce((s, v) => s + flt(v), 0),
				verification_status: Object.keys(map).length ? "estimated" : "confirmed",
				updated_at: new Date().toISOString(),
			});
			counters.reconciles += 1;
		}
	}

	async function mark_stale(customers, parts_in, reason) {
		const parts = scope_parts(parts_in);
		for (const customer of customers || []) {
			const id = record_id(parts, customer);
			const prev = memory.get(id) || {
				id,
				type: "volatile_finance",
				...parts,
				customer,
				server_outstanding: null,
				pending_effect_amount: 0,
				pending_by_invoice: {},
			};
			await persist({
				...prev,
				stale: true,
				verification_status: "stale",
				stale_reason: reason || "refresh_failed",
				updated_at: new Date().toISOString(),
			});
			counters.stale_marks += 1;
		}
	}

	async function load_from_idb(parts_in) {
		const parts = scope_parts(parts_in);
		const all = await nozom_pos.offline.db.get_all(STORE);
		memory = new Map();
		for (const row of all || []) {
			if (row.pos_profile !== parts.pos_profile) continue;
			if (row.user && row.user !== parts.user) continue;
			if (row.company && row.company !== parts.company) continue;
			if (row.site && row.site !== parts.site) continue;
			memory.set(row.id, row);
		}
		counters.loads += 1;
		return memory.size;
	}

	return {
		STORE,
		reset_counters,
		get_counters,
		scope_parts,
		record_id,
		get,
		apply_server_rows,
		apply_pending_effect,
		promote_effects_server_accepted,
		reconcile_invoice,
		mark_stale,
		load_from_idb,
		_memory: () => memory,
	};
})();

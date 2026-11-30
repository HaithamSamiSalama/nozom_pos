frappe.provide("nozom_pos.offline");

/**
 * Stage 15/17 — local pricing eligibility for standard fixed-price cart ops.
 *
 * Requires exact authorized catalog scope (site/user/company/profile/warehouse/PL)
 * and independently validated customer memory scope. Conversion factors must be > 0.
 * Customer-specific / qty / packing / currency mismatches force server pricing.
 * Item tax templates are never auto-applied from uniqueness alone.
 */
nozom_pos.offline.local_pricing = (() => {
	const counters = {
		local_adds: 0,
		local_qty_updates: 0,
		local_uom_updates: 0,
		server_fallbacks: 0,
		rejected_missing_price: 0,
		rejected_conversion: 0,
		idb_reads: 0,
		static_item_detail_rpcs: 0,
	};

	function reset_counters() {
		Object.keys(counters).forEach((k) => {
			counters[k] = 0;
		});
	}

	function get_counters() {
		return { ...counters };
	}

	function mark_server_fallback(reason) {
		counters.server_fallbacks += 1;
		return { ok: false, needs_server: true, reason: reason || "server_fallback" };
	}

	/** Stage 74 — shared 24h offline pricing policy validity (never extend locally). */
	const PRICING_POLICY_MAX_MS = 86400000;

	function is_pricing_policy_valid(policy, now = Date.now()) {
		return (
			policy?.version === 1 &&
			Number.isFinite(policy.checked_at) &&
			Number.isFinite(policy.expires_at) &&
			policy.checked_at <= now &&
			policy.expires_at > now &&
			policy.expires_at - policy.checked_at <= PRICING_POLICY_MAX_MS
		);
	}

	function cstr_safe(v) {
		return v == null ? "" : String(v).trim();
	}

	function current_catalog_scope_parts({ frm, settings } = {}) {
		const snap = nozom_pos.offline.catalog_snapshot;
		const site =
			frappe.boot?.sitename ||
			(typeof window !== "undefined" && window.location?.hostname) ||
			"";
		return {
			site,
			user: frappe.session?.user || "",
			company: frm?.doc?.company || settings?.company || window.cur_pos?.company || "",
			pos_profile: window.cur_pos?.pos_profile || settings?.name || settings?.pos_profile || "",
			warehouse:
				frm?.doc?.set_warehouse || settings?.warehouse || window.cur_pos?.settings?.warehouse || "",
			price_list:
				frm?.doc?.selling_price_list ||
				settings?.selling_price_list ||
				settings?.price_list ||
				"",
		};
	}

	function assert_catalog_scope({ frm, settings } = {}) {
		const mem = nozom_pos.offline.memory_catalog;
		const snap = nozom_pos.offline.catalog_snapshot;
		const active = mem?.get_active?.();
		if (!active?.scope || !active?.snapshot_id) {
			return { ok: false, reason: "memory_not_ready" };
		}
		if (!snap?.scope_key) {
			return { ok: false, reason: "scope_helper_missing" };
		}
		const parts = current_catalog_scope_parts({ frm, settings });
		const required = ["site", "user", "company", "pos_profile", "warehouse", "price_list"];
		for (const key of required) {
			if (!cstr_safe(parts[key])) {
				return { ok: false, reason: `missing_scope_${key}` };
			}
		}
		const expected = snap.scope_key(parts);
		if (expected !== active.scope) {
			return { ok: false, reason: "catalog_scope_mismatch" };
		}
		return { ok: true, parts, scope: expected };
	}

	function assert_customer_memory_scope({ frm, settings } = {}) {
		const customer = frm?.doc?.customer;
		if (!customer) return { ok: true, skipped: true };
		const mem = nozom_pos.offline.memory_customers;
		const snap = nozom_pos.offline.customer_snapshot;
		if (!mem?.is_ready_for_scope || !snap?.scope_key || !snap?.resolve_scope_parts) {
			// Customer memory optional for item-only pricing when no customer PL needed.
			return { ok: true, skipped: true };
		}
		const parts = snap.resolve_scope_parts({
			pos_profile: window.cur_pos?.pos_profile || settings?.name || "",
			company: frm?.doc?.company || settings?.company || "",
			settings: settings || window.cur_pos?.settings || {},
		});
		const scope = snap.scope_key(parts);
		if (!mem.is_ready_for_scope(scope)) {
			return { ok: false, reason: "customer_scope_mismatch" };
		}
		return { ok: true, scope };
	}

	function resolve_memory_row(item_code, uom) {
		const mem = nozom_pos.offline.memory_catalog;
		if (!mem?.get_item) return null;
		return mem.get_item(item_code, uom);
	}

	function customer_default_price_list(customer) {
		if (!customer) return "";
		const mem = nozom_pos.offline.memory_customers;
		if (mem?.get) {
			const row = mem.get(customer);
			if (row?.default_price_list) return String(row.default_price_list);
		}
		return "";
	}

	function conversion_is_valid(factor) {
		const n = flt(factor);
		return Number.isFinite(n) && n > 0;
	}

	function evaluate({ item, frm, settings, field } = {}) {
		const item_code = item?.item_code;
		if (!item_code) return mark_server_fallback("no_item");

		const catalog_scope = assert_catalog_scope({ frm, settings });
		if (!catalog_scope.ok) return mark_server_fallback(catalog_scope.reason);

		const customer_scope = assert_customer_memory_scope({ frm, settings });
		if (!customer_scope.ok) return mark_server_fallback(customer_scope.reason);

		const resolved = resolve_memory_row(item_code, item?.uom);
		if (!resolved) return mark_server_fallback("item_not_in_catalog");

		if (cint(resolved.has_serial_no) || cint(resolved.has_batch_no)) {
			return mark_server_fallback("serial_batch");
		}

		if (
			resolved.conversion_missing ||
			resolved.conversion_factor == null ||
			!conversion_is_valid(resolved.conversion_factor)
		) {
			counters.rejected_conversion += 1;
			return {
				ok: false,
				needs_server: false,
				reject: true,
				reason: "conversion_missing",
				row: resolved,
			};
		}

		if (resolved.price_missing || resolved.price_list_rate == null) {
			counters.rejected_missing_price += 1;
			return {
				ok: false,
				needs_server: false,
				reject: true,
				reason: "price_missing",
				row: resolved,
			};
		}

		const ignore =
			cint(frm?.doc?.ignore_pricing_rule) === 1 ||
			cint(settings?.ignore_pricing_rule) === 1;
		const policy =
			nozom_pos.offline.memory_catalog
				?.get_active?.()?.pricing_policy;

		const policy_valid = is_pricing_policy_valid(policy);

		const no_special_prices =
			policy_valid &&
			policy.customer_specific_prices === 0;

		const fixed_price_proven =
			no_special_prices &&
			policy.active_selling_rules === 0 &&
			policy.fixed_price_safe === true;

		if (policy_valid && !no_special_prices) {
			return mark_server_fallback("customer_specific_price");
		}

		if (!ignore && !fixed_price_proven) {
			return mark_server_fallback("dynamic_pricing");
		}

		const selling =
			frm?.doc?.selling_price_list || settings?.selling_price_list || settings?.price_list || "";
		const customer_pl = customer_default_price_list(frm?.doc?.customer);
		if (customer_pl && selling && customer_pl !== selling) {
			return mark_server_fallback("customer_price_list");
		}

		const doc_currency = cstr_safe(frm?.doc?.currency || settings?.currency || "");
		const price_currency = cstr_safe(resolved.currency || "");
		if (doc_currency && price_currency && doc_currency !== price_currency) {
			return mark_server_fallback("currency_mismatch");
		}
		const conversion_rate = flt(frm?.doc?.conversion_rate);
		if (conversion_rate && conversion_rate !== 1) {
			return mark_server_fallback("exchange_rate");
		}

		const prices = Array.isArray(resolved.item_prices) ? resolved.item_prices : [];
		if (prices.some((p) => p?.batch_no)) {
			return mark_server_fallback("batch_specific_price");
		}
		if (prices.some((p) => p?.customer)) {
			return mark_server_fallback("customer_specific_price");
		}
		const qty = flt(item?.qty != null ? item.qty : 1);
		if (
			prices.some(
				(p) =>
					(flt(p?.min_qty) > 1 && qty >= flt(p.min_qty)) ||
					(flt(p?.packing_unit) > 1 && qty % flt(p.packing_unit) === 0)
			)
		) {
			// Quantity/packing-conditioned prices — not proven equal to generic rate.
			return mark_server_fallback("quantity_price");
		}
		if (prices.some((p) => flt(p?.min_qty) > 0 || flt(p?.packing_unit) > 1)) {
			return mark_server_fallback("quantity_price_conditions");
		}

		return {
			ok: true,
			needs_server: false,
			reason: "local_fixed_price",
			row: resolved,
			rate: resolved.price_list_rate,
			conversion_factor: resolved.conversion_factor,
			uom: resolved.uom,
			stock_uom: resolved.stock_uom,
			currency: resolved.currency,
			item_taxes: resolved.item_taxes || [],
			field: field || null,
			scope: catalog_scope.scope,
		};
	}

	function apply_local_new_item(item_row, decision, { warehouse } = {}) {
		counters.local_adds += 1;
		const row = decision.row || {};
		const rate = Number(decision.rate);

		if (decision.rate == null ||
			decision.rate === "" ||
			!Number.isFinite(rate)) {
			throw new Error(__("Price is not set for the item."));
		}

		const qty = flt(item_row.qty) || 1;
		const conversion_factor = flt(decision.conversion_factor);
		if (!conversion_is_valid(conversion_factor)) {
			throw new Error(__("Conversion factor is missing for this UOM."));
		}

		item_row.item_name = row.item_name || item_row.item_code;
		item_row.description = row.description || item_row.description || "";
		item_row.stock_uom = decision.stock_uom || row.stock_uom || item_row.uom;
		item_row.uom = decision.uom || row.uom || item_row.stock_uom;
		item_row.conversion_factor = conversion_factor;
		item_row.warehouse = warehouse || item_row.warehouse;
		item_row.price_list_rate = rate;
		item_row.rate = rate;
		item_row.amount = flt(rate * qty);
		item_row.discount_percentage = 0;
		item_row.discount_amount = 0;
		item_row.stock_qty = flt(qty * conversion_factor);
		item_row.has_serial_no = 0;
		item_row.has_batch_no = 0;
		item_row.use_serial_batch_fields = 1;
		// Do NOT auto-apply item_tax_template from uniqueness — ERPNext tax
		// category/company/validity selection remains authoritative.
		return item_row;
	}

	function apply_local_qty(item_row, qty) {
		counters.local_qty_updates += 1;
		const conversion_factor = flt(item_row.conversion_factor);
		if (!conversion_is_valid(conversion_factor)) {
			throw new Error(__("Conversion factor is missing for this UOM."));
		}
		item_row.qty = flt(qty);
		item_row.stock_qty = flt(item_row.qty) * conversion_factor;
		item_row.amount = flt(item_row.rate) * flt(item_row.qty);
		return item_row;
	}

	function apply_local_uom(item_row, decision) {
		counters.local_uom_updates += 1;
		const conversion_factor = flt(decision.conversion_factor);
		if (!conversion_is_valid(conversion_factor)) {
			throw new Error(__("Conversion factor is missing for this UOM."));
		}
		item_row.uom = decision.uom;
		item_row.conversion_factor = conversion_factor;
		item_row.price_list_rate = decision.rate;
		item_row.rate = decision.rate;
		item_row.stock_qty = flt(item_row.qty) * conversion_factor;
		item_row.amount = flt(item_row.rate) * flt(item_row.qty);
		return item_row;
	}

	return {
		reset_counters,
		get_counters,
		evaluate,
		resolve_memory_row,
		assert_catalog_scope,
		assert_customer_memory_scope,
		apply_local_new_item,
		apply_local_qty,
		apply_local_uom,
		mark_server_fallback,
		conversion_is_valid,
		is_pricing_policy_valid,
		PRICING_POLICY_MAX_MS,
	};
})();

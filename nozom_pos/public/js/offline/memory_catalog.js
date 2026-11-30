frappe.provide("nozom_pos.offline");

/**
 * Stage 09 — in-memory catalog indexes loaded once per POS session/scope
 * from the authorized active IndexedDB generation.
 *
 * Search / group / barcode paths must hit these Maps/Sets — never repeated
 * IndexedDB getAll or catalog page APIs after a successful load.
 */
nozom_pos.offline.memory_catalog = (() => {
	let active = null;
	const counters = {
		idb_get_all: 0,
		idb_get_meta: 0,
		loads: 0,
		swaps: 0,
		searches: 0,
		barcode_lookups: 0,
	};

	function reset_counters() {
		counters.idb_get_all = 0;
		counters.idb_get_meta = 0;
		counters.loads = 0;
		counters.swaps = 0;
		counters.searches = 0;
		counters.barcode_lookups = 0;
	}

	function get_counters() {
		return { ...counters };
	}

	function normalize_text(value) {
		return String(value || "")
			.toLowerCase()
			.replace(/\s+/g, " ")
			.trim();
	}

	function normalize_barcode(value) {
		// Preserve leading zeros — only trim surrounding whitespace.
		return String(value ?? "").trim();
	}

	function expand_descendant_groups(groups) {
		const by_parent = new Map();
		(groups || []).forEach((g) => {
			const name = String(g?.name || "").trim();
			if (!name) return;
			const parent = String(g.parent_item_group || "").trim();
			if (!by_parent.has(parent)) by_parent.set(parent, []);
			by_parent.get(parent).push(name);
		});
		const descendants = new Map();
		const all_names = (groups || []).map((g) => String(g?.name || "").trim()).filter(Boolean);
		for (const root of all_names) {
			const allowed = new Set([root]);
			const queue = [root];
			while (queue.length) {
				const current = queue.shift();
				for (const child of by_parent.get(current) || []) {
					if (allowed.has(child)) continue;
					allowed.add(child);
					queue.push(child);
				}
			}
			descendants.set(root, allowed);
		}
		return descendants;
	}

	function project_row(row) {
		const conversion_missing = Boolean(row.conversion_missing) || row.conversion_factor == null;
		const price_missing =
			Boolean(row.price_missing) ||
			(row.price_list_rate === null || row.price_list_rate === undefined);
		return {
			item_code: row.item_code,
			item_name: row.item_name,
			description: row.description,
			stock_uom: row.stock_uom,
			sales_uom: row.sales_uom,
			item_image: row.item_image,
			is_stock_item: row.is_stock_item,
			has_serial_no: row.has_serial_no,
			has_batch_no: row.has_batch_no,
			// Preserve legitimate zero prices; only null/undefined means missing.
			price_list_rate: price_missing ? null : row.price_list_rate,
			price_missing,
			currency: row.currency,
			uom: row.uom,
			conversion_factor: conversion_missing ? null : row.conversion_factor,
			conversion_missing,
			uoms: row.uoms || [],
			item_prices: row.item_prices || [],
			item_taxes: row.item_taxes || [],
			batch_no: row.batch_no,
			serial_no: row.serial_no,
			barcode: row.barcode,
			barcodes: row.barcodes || [],
			ambiguous_barcodes: row.ambiguous_barcodes || [],
			actual_qty: row.actual_qty,
			item_group: row.item_group,
			warehouse: row.warehouse,
			_from_cache: true,
			_from_snapshot: true,
			_from_memory: true,
		};
	}

	/**
	 * Resolve selling UOM + conversion + price for a barcode hit.
	 * Does not invent conversion 1 or silent zero prices for missing rates.
	 */
	function resolve_row_for_uom(row, target_uom) {
		const stock_uom = row.stock_uom || row.uom || "";
		const uom = String(target_uom || row.uom || stock_uom || "").trim();
		const uom_rows = Array.isArray(row.uoms) ? row.uoms : [];
		let conversion_factor = null;
		let conversion_missing = true;

		if (!uom || uom === stock_uom) {
			conversion_factor = 1;
			conversion_missing = false;
		} else {
			const found = uom_rows.find((entry) => String(entry?.uom || "") === uom);
			if (found && found.conversion_factor != null) {
				conversion_factor = flt(found.conversion_factor);
				conversion_missing = false;
			} else if (row.uom === uom && row.conversion_factor != null && !row.conversion_missing) {
				conversion_factor = flt(row.conversion_factor);
				conversion_missing = false;
			}
		}

		const prices = Array.isArray(row.item_prices) ? row.item_prices : [];
		let price_list_rate = null;
		let currency = row.currency || null;
		let batch_no = row.batch_no || "";
		const exact_price = prices.find((p) => String(p?.uom || "") === uom);
		if (exact_price && exact_price.price_list_rate != null) {
			price_list_rate = exact_price.price_list_rate;
			currency = exact_price.currency || currency;
			batch_no = exact_price.batch_no || batch_no;
		} else {
			const stock_price = prices.find((p) => String(p?.uom || "") === stock_uom);
			if (
				stock_price &&
				stock_price.price_list_rate != null &&
				!conversion_missing &&
				conversion_factor != null
			) {
				price_list_rate = flt(stock_price.price_list_rate) * flt(conversion_factor);
				currency = stock_price.currency || currency;
				batch_no = stock_price.batch_no || batch_no;
			} else if (String(row.uom || "") === uom && row.price_list_rate != null) {
				price_list_rate = row.price_list_rate;
			}
		}

		return project_row({
			...row,
			uom,
			conversion_factor: conversion_missing ? null : conversion_factor,
			conversion_missing,
			price_list_rate,
			price_missing: price_list_rate == null,
			currency,
			batch_no,
		});
	}

	function build_indexes(items, groups, meta, scope) {
		const result = build_indexes_base(items, groups, meta, scope);

		return {
			...result,
			pricing_policy: meta?.pricing_policy || null,
		};
	}

	function build_indexes_base(items, groups, meta, scope) {
		const by_code = new Map();
		const by_normalized_name = new Map();
		const by_group = new Map();
		const barcode_exact = new Map(); // barcode -> [{row, uom}]
		const ambiguous_barcodes = new Set();
		const ordered = [];

		const sorted_items = [...(items || [])].sort((a, b) => {
			const code = String(a.item_code || "").localeCompare(String(b.item_code || ""), undefined, {
				numeric: true,
				sensitivity: "base",
			});
			if (code !== 0) return code;
			const name = String(a.item_name || "").localeCompare(String(b.item_name || ""), undefined, {
				sensitivity: "base",
			});
			if (name !== 0) return name;
			return String(a.uom || "").localeCompare(String(b.uom || ""), undefined, {
				sensitivity: "base",
			});
		});

		for (const raw of sorted_items) {
			const row = {
				...raw,
				_norm_code: normalize_text(raw.item_code),
				_norm_name: normalize_text(raw.item_name),
				_norm_desc: normalize_text(raw.description),
				_search_blob: normalize_text(
					`${raw.item_code || ""} ${raw.item_name || ""} ${raw.description || ""}`
				),
			};
			ordered.push(row);

			if (!by_code.has(row.item_code)) by_code.set(row.item_code, []);
			by_code.get(row.item_code).push(row);

			const nname = row._norm_name;
			if (nname) {
				if (!by_normalized_name.has(nname)) by_normalized_name.set(nname, []);
				by_normalized_name.get(nname).push(row);
			}

			const group = String(row.item_group || "").trim();
			if (group) {
				if (!by_group.has(group)) by_group.set(group, []);
				by_group.get(group).push(row);
			}

			// Authoritative barcode→UOM mappings from barcodes[] first.
			// Do not inject primary barcode as default-UOM when a mapping already exists.
			const barcode_entries = [];
			const seen_barcodes = new Set();
			(row.barcodes || []).forEach((b) => {
				let bc = "";
				let uom = "";
				if (typeof b === "string") {
					bc = b;
					uom = row.uom || "";
				} else if (b?.barcode) {
					bc = b.barcode;
					uom = b.uom || "";
				}
				const key = normalize_barcode(bc);
				if (!key) return;
				seen_barcodes.add(key);
				barcode_entries.push({ barcode: key, uom });
			});
			const primary = normalize_barcode(row.barcode);
			if (primary && !seen_barcodes.has(primary)) {
				barcode_entries.push({ barcode: primary, uom: row.uom || "" });
			}

			for (const entry of barcode_entries) {
				const bc = entry.barcode;
				if (!barcode_exact.has(bc)) barcode_exact.set(bc, []);
				barcode_exact.get(bc).push({ row, uom: entry.uom || "" });
			}

			(row.ambiguous_barcodes || []).forEach((bc) => {
				const key = normalize_barcode(bc);
				if (key) ambiguous_barcodes.add(key);
			});
		}

		// Cross-item ambiguous barcodes (same code on different items).
		for (const [bc, hits] of barcode_exact.entries()) {
			const item_codes = new Set(hits.map((h) => h.row.item_code));
			const uoms = new Set(hits.map((h) => h.uom || ""));
			if (item_codes.size > 1 || uoms.size > 1) ambiguous_barcodes.add(bc);
		}

		const group_rows = [...(groups || [])].sort((a, b) =>
			String(a.name || "").localeCompare(String(b.name || ""))
		);
		const descendant_groups = expand_descendant_groups(group_rows);
		const group_by_name = new Map(group_rows.map((g) => [String(g.name || ""), g]));

		return {
			scope,
			meta: meta || null,
			snapshot_id: meta?.active_snapshot_id || null,
			catalog_revision: meta?.catalog_revision || null,
			loaded_at: new Date().toISOString(),
			ordered,
			by_code,
			by_normalized_name,
			by_group,
			barcode_exact,
			ambiguous_barcodes,
			groups: group_rows,
			group_by_name,
			descendant_groups,
			hide_unavailable_items: cint(meta?.hide_unavailable_items),
		};
	}

	function is_ready_for_scope(scope) {
		return Boolean(active && active.scope === scope && active.snapshot_id);
	}

	function get_active() {
		return active;
	}

	/** Stage 74 — update in-memory pricing policy after server-verified renewal. */
	function update_pricing_policy(policy, meta_patch = {}) {
		if (!active) return null;
		active = {
			...active,
			pricing_policy: policy || null,
			meta: {
				...(active.meta || {}),
				pricing_policy: policy || null,
				...meta_patch,
			},
		};
		return active;
	}

	function clear() {
		active = null;
	}

	async function load_from_active_snapshot(scope_parts = {}) {
		const catalog = nozom_pos.offline.catalog;
		const snap = nozom_pos.offline.catalog_snapshot;
		if (!snap?.get_active_generation) {
			throw new Error("catalog_snapshot.get_active_generation unavailable");
		}

		const resolved = catalog?.resolve_scope_key
			? await catalog.resolve_scope_key(scope_parts)
			: {
					scope: snap.scope_key(scope_parts),
					parts: scope_parts,
			  };
		const scope = resolved.scope;
		counters.idb_get_meta += 1;
		counters.idb_get_all += 2;
		const generation = await snap.get_active_generation(scope);
		if (!generation.complete) {
			clear();
			return { ok: false, reason: "incomplete_or_missing", scope, parts: resolved.parts };
		}
		const next = build_indexes(generation.items, generation.groups, generation.meta, scope);
		active = next;
		counters.loads += 1;
		return { ok: true, scope, parts: resolved.parts, catalog: next };
	}

	/**
	 * Atomic memory swap after a successful refresh. Failure paths must not call this.
	 */
	function swap_from_rows({ scope, items, groups, meta }) {
		const next = build_indexes(items, groups, meta, scope);
		active = next;
		counters.swaps += 1;
		return next;
	}

	async function swap_from_active_snapshot(scope) {
		const snap = nozom_pos.offline.catalog_snapshot;
		counters.idb_get_meta += 1;
		counters.idb_get_all += 2;
		const generation = await snap.get_active_generation(scope);
		if (!generation.complete) {
			return { ok: false, reason: "incomplete_or_missing" };
		}
		swap_from_rows({
			scope,
			items: generation.items,
			groups: generation.groups,
			meta: generation.meta,
		});
		return { ok: true, catalog: active };
	}

	function is_unrestricted_item_group(item_group) {
		const group = String(item_group || "").trim();
		if (!group) return true;
		const normalized = group.toLowerCase();
		return (
			normalized === "all items" ||
			normalized === "all item groups" ||
			normalized === "all item group"
		);
	}

	function filter_by_group(rows, item_group) {
		if (is_unrestricted_item_group(item_group) || !active) return rows;
		const allowed =
			active.descendant_groups.get(String(item_group).trim()) ||
			new Set([String(item_group).trim()]);
		return rows.filter((row) => {
			const row_group = String(row.item_group || "").trim();
			if (!row_group) return false;
			return allowed.has(row_group);
		});
	}

	function lookup_barcode(raw_barcode) {
		counters.barcode_lookups += 1;
		if (!active) return { status: "no_catalog" };
		const barcode = normalize_barcode(raw_barcode);
		if (!barcode) return { status: "empty" };

		const hits = active.barcode_exact.get(barcode) || [];
		if (!hits.length) return { status: "unknown", barcode };

		const item_codes = new Set(hits.map((h) => h.row.item_code));
		const uoms = new Set(hits.map((h) => h.uom || ""));
		if (item_codes.size > 1 || uoms.size > 1 || active.ambiguous_barcodes.has(barcode)) {
			return {
				status: "ambiguous",
				barcode,
				hits: hits.map((h) => resolve_row_for_uom(h.row, h.uom || h.row.uom)),
			};
		}

		const hit = hits[0];
		const projected = resolve_row_for_uom(hit.row, hit.uom || hit.row.uom);
		if (
			active.hide_unavailable_items &&
			cint(projected.is_stock_item) &&
			flt(projected.actual_qty) <= 0
		) {
			return { status: "unavailable", barcode, item: projected };
		}
		if (projected.conversion_missing || projected.conversion_factor == null) {
			return { status: "conversion_missing", barcode, item: projected };
		}
		if (projected.price_list_rate == null) {
			return { status: "missing_price", barcode, item: projected };
		}
		// price_list_rate 0 is a legitimate configured price.
		return {
			status: "exact",
			barcode,
			item: projected,
			uom: projected.uom,
		};
	}

	function search({
		search_term = "",
		item_group = "",
		start = 0,
		page_length = 40,
		barcode_mode = false,
	} = {}) {
		counters.searches += 1;
		if (!active) return { ready: false, items: [], barcode: null };

		const term_raw = String(search_term || "");
		const term = normalize_text(term_raw);
		const hide = active.hide_unavailable_items;

		// Exact barcode precedence (including leading zeros).
		if (term_raw && (barcode_mode || term_raw === normalize_barcode(term_raw))) {
			const bc = lookup_barcode(term_raw);
			if (bc.status === "exact") {
				// Item already carries resolved alternate barcode UOM/price.
				return {
					ready: true,
					items: [bc.item],
					barcode: bc.barcode,
					barcode_status: "exact",
					uom: bc.uom || bc.item?.uom || null,
					serial_no: null,
					batch_no: null,
				};
			}
			if (bc.status === "ambiguous") {
				return {
					ready: true,
					items: bc.hits || [],
					barcode: bc.barcode,
					barcode_status: "ambiguous",
				};
			}
			if (
				bc.status === "conversion_missing" ||
				bc.status === "missing_price" ||
				bc.status === "unavailable"
			) {
				return {
					ready: true,
					items: bc.item ? [bc.item] : [],
					barcode: bc.barcode,
					barcode_status: bc.status,
				};
			}
			if (bc.status === "unknown" && barcode_mode) {
				// Unknown scanned barcode must not fall through to generic substring search
				// that would later trigger server catalog fallback.
				return {
					ready: true,
					items: [],
					barcode: bc.barcode,
					barcode_status: "unknown",
				};
			}
		}

		let rows = active.ordered;
		if (hide) {
			rows = rows.filter(
				(row) => !(cint(row.is_stock_item) && flt(row.actual_qty) <= 0)
			);
		}
		rows = filter_by_group(rows, item_group);

		if (term) {
			const barcode_hits = new Set();
			for (const [bc, hits] of active.barcode_exact.entries()) {
				if (normalize_text(bc).includes(term)) {
					hits.forEach((h) => barcode_hits.add(h.row));
				}
			}
			rows = rows.filter((row) => {
				if (row._search_blob.includes(term)) return true;
				if (row._norm_code.includes(term)) return true;
				if (row._norm_name.includes(term)) return true;
				if (row._norm_desc.includes(term)) return true;
				return barcode_hits.has(row);
			});
		}

		const start_idx = cint(start) || 0;
		const limit = cint(page_length) || 40;
		return {
			ready: true,
			items: rows.slice(start_idx, start_idx + limit).map(project_row),
			barcode: null,
			barcode_status: null,
			total: rows.length,
		};
	}

	function get_groups() {
		if (!active) return null;
		return active.groups;
	}

	function get_parent_item_group_label() {
		if (!active) return null;
		const names = active.groups.map((g) => String(g.name || ""));
		if (names.includes("All Item Groups")) return "All Item Groups";
		if (!names.length) return "All Item Groups";
		return "All Item Groups";
	}

	function get_item(item_code, uom) {
		if (!active || !item_code) return null;
		const rows = active.by_code?.get?.(item_code);
		const base = Array.isArray(rows) ? rows[0] : rows;
		if (!base) return null;
		return resolve_row_for_uom(base, uom || base.uom);
	}

	return {
		load_from_active_snapshot,
		swap_from_rows,
		swap_from_active_snapshot,
		is_ready_for_scope,
		get_active,
		update_pricing_policy,
		get_item,
		clear,
		search,
		lookup_barcode,
		resolve_row_for_uom,
		project_row,
		get_groups,
		get_parent_item_group_label,
		normalize_barcode,
		normalize_text,
		get_counters,
		reset_counters,
		_build_indexes: build_indexes,
	};
})();

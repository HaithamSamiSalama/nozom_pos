frappe.provide("nozom_pos.offline");

/**
 * Local catalog / POS config / recent-orders cache.
 */
nozom_pos.offline.catalog = (() => {
	const db = () => nozom_pos.offline.db;

	function enc_part(value) {
		return encodeURIComponent(String(value ?? ""));
	}

	function item_id(pos_profile, price_list, item_code, uom, scope_parts = {}) {
		// Legacy online-cache key — exact scope+user. Never used for immutable snapshot rows.
		return [
			"legacy",
			enc_part(scope_parts.site),
			enc_part(scope_parts.user),
			enc_part(scope_parts.company),
			enc_part(pos_profile),
			enc_part(scope_parts.warehouse),
			enc_part(price_list),
			enc_part(item_code),
			enc_part(uom),
		].join("!");
	}

	function legacy_item_id_compat(pos_profile, price_list, item_code, uom) {
		// Pre-Stage-07 key format kept readable for migration-era rows only.
		return `${pos_profile}::${price_list || ""}::${item_code}::${uom || ""}`;
	}

	function current_scope_parts({ pos_profile, price_list, warehouse, company } = {}) {
		const frappe_obj = (typeof window !== "undefined" && window.frappe) || globalThis.frappe || frappe;
		const loc = (typeof window !== "undefined" && window.location) || globalThis.location;
		const config_wh = warehouse;
		return {
			site: frappe_obj?.boot?.sitename || loc?.hostname || "",
			user: frappe_obj?.session?.user || "",
			company: company || "",
			pos_profile: pos_profile || "",
			warehouse: config_wh || "",
			price_list: price_list || "",
		};
	}

	async function resolve_scope_key({ pos_profile, price_list, warehouse, company } = {}) {
		const config = pos_profile ? await get_pos_config(pos_profile) : null;
		const parts = current_scope_parts({
			pos_profile,
			price_list: price_list || config?.price_list || "",
			warehouse:
				warehouse || config?.warehouse || config?.settings?.warehouse || "",
			company: company || config?.company || config?.settings?.company || "",
		});
		const snap = nozom_pos.offline.catalog_snapshot;
		if (snap?.scope_key) return { scope: snap.scope_key(parts), parts };
		return {
			scope: [
				parts.site,
				parts.user,
				parts.company,
				parts.pos_profile,
				parts.warehouse,
				parts.price_list,
			].join("::"),
			parts,
		};
	}

	function recent_id(doctype, name) {
		return `${doctype}::${name}`;
	}

	/** Empty / All Items / root label — do not restrict by group. */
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

	/**
	 * Expand a selected group to itself + descendants using cached parent links.
	 * Incomplete hierarchy data still always includes the selected group name.
	 */
	function expand_group_names(groups, selected) {
		const root = String(selected || "").trim();
		const allowed = new Set();
		if (!root) return allowed;
		allowed.add(root);

		const by_parent = new Map();
		(groups || []).forEach((g) => {
			const name = String(g?.name || "").trim();
			if (!name) return;
			const parent = String(g.parent_item_group || "").trim();
			if (!by_parent.has(parent)) by_parent.set(parent, []);
			by_parent.get(parent).push(name);
		});

		const queue = [root];
		while (queue.length) {
			const current = queue.shift();
			for (const child of by_parent.get(current) || []) {
				if (allowed.has(child)) continue;
				allowed.add(child);
				queue.push(child);
			}
		}
		return allowed;
	}

	/**
	 * Fail-closed group filter for offline/cache rows.
	 * Missing item_group metadata never yields an unfiltered result for a specific group.
	 */
	function filter_rows_by_item_group(rows, item_group, groups = []) {
		if (is_unrestricted_item_group(item_group)) {
			return Array.isArray(rows) ? [...rows] : [];
		}
		const allowed = expand_group_names(groups, item_group);
		return (rows || []).filter((row) => {
			const row_group = String(row?.item_group || "").trim();
			if (!row_group) return false;
			return allowed.has(row_group);
		});
	}

	async function save_pos_config({
		pos_profile,
		company,
		pos_opening,
		settings,
		price_list,
		user,
		profile_modified,
	}) {
		const id = `pos_config::${pos_profile}`;
		const sanitized = sanitize_settings(settings);
		const record = {
			id,
			type: "pos_config",
			pos_profile,
			company,
			pos_opening,
			price_list: price_list || settings?.selling_price_list || null,
			warehouse: settings?.warehouse || null,
			user: user || frappe.session.user,
			settings: sanitized,
			profile_modified: profile_modified || sanitized?.modified || null,
			cached_at: new Date().toISOString(),
		};

		await db().put("config", record);
		await db().put("meta", {
			id: "last_config_sync",
			pos_profile,
			profile_modified: record.profile_modified,
			cached_at: record.cached_at,
		});
		return record;
	}

	function sanitize_settings(settings) {
		if (!settings) return {};
		try {
			return JSON.parse(JSON.stringify(settings));
		} catch (e) {
			return {
				name: settings.name,
				// NOZOM_KEYBOARD_OFFLINE_SETTINGS
				nozom_pos_keyboard_enabled: settings.nozom_pos_keyboard_enabled ?? 0,
				nozom_pos_keyboard_show_bar: settings.nozom_pos_keyboard_show_bar ?? 0,
				nozom_pos_keyboard_f1: settings.nozom_pos_keyboard_f1 ?? null,
				nozom_pos_keyboard_f2: settings.nozom_pos_keyboard_f2 ?? null,
				nozom_pos_keyboard_f3: settings.nozom_pos_keyboard_f3 ?? null,
				nozom_pos_keyboard_f4: settings.nozom_pos_keyboard_f4 ?? null,
				nozom_pos_keyboard_f5: settings.nozom_pos_keyboard_f5 ?? null,
				nozom_pos_keyboard_f6: settings.nozom_pos_keyboard_f6 ?? null,
				nozom_pos_keyboard_f7: settings.nozom_pos_keyboard_f7 ?? null,
				nozom_pos_keyboard_f8: settings.nozom_pos_keyboard_f8 ?? null,
				nozom_pos_keyboard_f9: settings.nozom_pos_keyboard_f9 ?? null,
				nozom_pos_keyboard_f10: settings.nozom_pos_keyboard_f10 ?? null,
				nozom_pos_keyboard_f11: settings.nozom_pos_keyboard_f11 ?? null,
				nozom_pos_keyboard_f12: settings.nozom_pos_keyboard_f12 ?? null,
				warehouse: settings.warehouse,
				currency: settings.currency,
				selling_price_list: settings.selling_price_list,
				payments: settings.payments,
				customer_groups: settings.customer_groups,
				disable_rounded_total: settings.disable_rounded_total,
				frm_doctype: settings.frm_doctype,
				allow_partial_payment: settings.allow_partial_payment,
				print_format: settings.print_format,
				print_format_2: settings.print_format_2,
				nozom_printing_method: settings.nozom_printing_method || "Browser Printing",
			};
		}
	}

	async function get_pos_config(pos_profile) {
		return db().get("config", `pos_config::${pos_profile}`);
	}

	async function enrich_serial_batch_flags(items) {
		const codes = [...new Set((items || []).map((i) => i.item_code).filter(Boolean))];
		if (!codes.length) return items;
		if (!nozom_pos.offline.network?.is_online?.()) return items;

		try {
			const r = await frappe.call({
				method: "frappe.client.get_list",
				args: {
					doctype: "Item",
					filters: [["name", "in", codes]],
					fields: ["name", "has_serial_no", "has_batch_no"],
					limit_page_length: codes.length,
				},
			});
			const map = {};
			const rows = Array.isArray(r.message) ? r.message : [];
			rows.forEach((row) => {
				map[row.name] = row;
			});
			(items || []).forEach((item) => {
				const meta = map[item.item_code];
				if (!meta) return;
				item.has_serial_no = cint(meta.has_serial_no);
				item.has_batch_no = cint(meta.has_batch_no);
			});
		} catch (e) {
			console.warn("NOZOM POS serial/batch enrich failed:", e);
		}
		return items;
	}

	async function cache_items({ pos_profile, price_list, items, warehouse, company }) {
		/**
		 * Legacy online-response cache only.
		 * Never writes/deletes immutable catalog_items / catalog_groups generations.
		 */
		if (!pos_profile || !items?.length) return 0;

		await enrich_serial_batch_flags(items);

		const cached_at = new Date().toISOString();
		const config = await get_pos_config(pos_profile);
		const wh = warehouse || config?.warehouse || config?.settings?.warehouse || "";
		const { scope, parts } = await resolve_scope_key({
			pos_profile,
			price_list,
			warehouse: wh,
			company: company || config?.company || config?.settings?.company || "",
		});

		const records = items
			.filter((item) => item && item.item_code)
			.map((item) => ({
				id: item_id(pos_profile, price_list, item.item_code, item.uom, parts),
				pos_profile,
				price_list: price_list || "",
				warehouse: wh,
				site: parts.site,
				user: parts.user,
				company: parts.company,
				scope_key: scope,
				item_code: item.item_code,
				item_name: item.item_name || item.item_code,
				item_group: item.item_group || "",
				description: item.description || "",
				uom: item.uom || item.stock_uom || "",
				stock_uom: item.stock_uom || item.uom || "",
				sales_uom: item.sales_uom || item.stock_uom || item.uom || "",
				conversion_factor:
					item.conversion_factor == null ? null : flt(item.conversion_factor),
				uoms: Array.isArray(item.uoms) ? item.uoms : [],
				item_prices: Array.isArray(item.item_prices) ? item.item_prices : [],
				price_list_rate: item.price_list_rate,
				currency: item.currency,
				actual_qty: item.actual_qty,
				is_stock_item: item.is_stock_item,
				has_serial_no: cint(item.has_serial_no),
				has_batch_no: cint(item.has_batch_no),
				item_image: item.item_image || item.image || null,
				barcode: item.barcode || "",
				barcodes: Array.isArray(item.barcodes) ? item.barcodes : [],
				batch_no: item.batch_no || "",
				serial_no: item.serial_no || "",
				cached_at,
				_legacy_online: true,
				_immutable: false,
			}));

		await db().put_many("items", records);
		await db().put("meta", {
			id: `legacy_items_sync::${pos_profile}::${price_list || ""}`,
			pos_profile,
			price_list: price_list || "",
			count: records.length,
			cached_at,
			legacy: true,
		});

		return records.length;
	}

	function legacy_row_matches_scope(row, parts, { require_user = true } = {}) {
		if (!row || row._immutable) return false;
		if ((row.site || "") !== (parts.site || "")) return false;
		if ((row.company || "") !== (parts.company || "")) return false;
		if ((row.pos_profile || "") !== (parts.pos_profile || "")) return false;
		if ((row.warehouse || "") !== (parts.warehouse || "")) return false;
		if ((row.price_list || "") !== (parts.price_list || "")) return false;
		if (require_user) {
			if (!row.user || !parts.user || row.user !== parts.user) return false;
		}
		return true;
	}

	async function get_cached_item({
		pos_profile,
		price_list,
		item_code,
		uom,
		warehouse,
		company,
	}) {
		if (!item_code) return null;

		const { scope, parts } = await resolve_scope_key({
			pos_profile,
			price_list,
			warehouse,
			company,
		});

		// 1) Prefer immutable active snapshot for the exact current scope.
		try {
			const snap = nozom_pos.offline.catalog_snapshot;
			const meta = await snap?.get_active_meta?.(scope);
			const complete =
				meta &&
				(meta.status === "complete" || meta.completion_status === "complete") &&
				meta.active_snapshot_id;
			if (complete && snap?.get_active_items) {
				const active_rows = await snap.get_active_items(scope);
				// Exact UOM match only — never silently return a wrong-UOM row.
				const exact = active_rows.find((r) => {
					if (r.item_code !== item_code) return false;
					if ((r.price_list || "") !== (price_list || parts.price_list || "")) return false;
					if (parts.user && r.user && r.user !== parts.user) return false;
					if (uom) return (r.uom || "") === uom;
					return true;
				});
				// Complete snapshot is authoritative even when the item/UOM is missing.
				return exact || null;
			}
		} catch (e) {
			/* fall through to legacy when no complete snapshot */
		}

		// 2) Legacy online cache — exact key + full scope+user.
		// No cross-price-list fallback. No cross-UOM fallback.
		const id = item_id(pos_profile, price_list, item_code, uom, parts);
		let row = await db().get("items", id);
		if (row && legacy_row_matches_scope(row, parts)) return row;

		const compat = legacy_item_id_compat(pos_profile, price_list, item_code, uom);
		row = await db().get("items", compat);
		if (row && legacy_row_matches_scope(row, parts)) return row;

		if (!price_list) return null;
		const all = await db().get_all("items");
		return (
			all.find(
				(r) =>
					legacy_row_matches_scope(r, parts) &&
					r.item_code === item_code &&
					(!uom || r.uom === uom)
			) || null
		);
	}

	function barcode_haystack(row) {
		const parts = [row.barcode || ""];
		(row.barcodes || []).forEach((b) => {
			if (typeof b === "string") parts.push(b);
			else if (b?.barcode) parts.push(b.barcode);
		});
		return parts.join(" ");
	}

	async function should_hide_unavailable(pos_profile, price_list) {
		const config = await get_pos_config(pos_profile);
		if (cint(config?.settings?.hide_unavailable_items)) return true;
		try {
			const { scope } = await resolve_scope_key({
				pos_profile,
				price_list: price_list || config?.price_list || "",
				warehouse: config?.warehouse || config?.settings?.warehouse || "",
				company: config?.company || config?.settings?.company || "",
			});
			const snap = nozom_pos.offline.catalog_snapshot;
			const meta = await snap?.get_active_meta?.(scope);
			return Boolean(cint(meta?.hide_unavailable_items));
		} catch (e) {
			return false;
		}
	}

	async function load_search_rows({ pos_profile, price_list, warehouse, company }) {
		const { scope, parts } = await resolve_scope_key({
			pos_profile,
			price_list,
			warehouse,
			company,
		});
		const snap = nozom_pos.offline.catalog_snapshot;
		if (snap?.get_active_meta) {
			const meta = await snap.get_active_meta(scope);
			const complete =
				meta &&
				(meta.status === "complete" || meta.completion_status === "complete") &&
				meta.active_snapshot_id;
			if (complete) {
				// Empty complete snapshot is authoritative — never resurrect legacy rows.
				const active = (await snap.get_active_items?.(scope)) || [];
				const groups = (await snap.get_active_groups?.(scope)) || [];
				return {
					rows: active,
					groups,
					from_snapshot: true,
					scope,
					parts,
					meta,
				};
			}
		}
		// Legacy incomplete caches are never treated as a complete authorized snapshot.
		const all = await db().get_all("items");
		const rows = all.filter((row) => legacy_row_matches_scope(row, { ...parts, pos_profile, price_list: price_list || parts.price_list }));
		return {
			rows,
			groups: await get_item_groups(pos_profile, {
				price_list,
				warehouse,
				company,
				allow_legacy: true,
			}),
			from_snapshot: false,
			scope,
			parts,
		};
	}

	async function search_items({
		pos_profile,
		price_list,
		search_term = "",
		item_group = "",
		start = 0,
		page_length = 40,
		warehouse = "",
		company = "",
	}) {
		const loaded = await load_search_rows({
			pos_profile,
			price_list,
			warehouse,
			company,
		});
		const term = (search_term || "").toLowerCase().trim();
		const hide_unavailable = await should_hide_unavailable(pos_profile, price_list);

		let rows = loaded.rows.filter((row) => {
			if (row.pos_profile !== pos_profile) return false;
			if ((row.price_list || "") !== (price_list || "")) return false;
			// Display-only stock filter — master snapshot still retains zero-qty rows.
			if (hide_unavailable && cint(row.is_stock_item) && flt(row.actual_qty) <= 0) {
				return false;
			}
			if (!term) return true;

			const hay = `${row.item_code || ""} ${row.item_name || ""} ${barcode_haystack(row)} ${
				row.description || ""
			}`.toLowerCase();
			return hay.includes(term);
		});

		// Specific groups fail closed — never skip filtering when metadata is missing.
		if (!is_unrestricted_item_group(item_group)) {
			rows = filter_rows_by_item_group(rows, item_group, loaded.groups || []);
		}

		// Stable cashier order — never reshuffle by cache timestamp.
		rows.sort((a, b) => {
			const code = String(a.item_code || "").localeCompare(String(b.item_code || ""), undefined, {
				numeric: true,
				sensitivity: "base",
			});
			if (code !== 0) return code;
			return String(a.item_name || "").localeCompare(String(b.item_name || ""), undefined, {
				sensitivity: "base",
			});
		});

		const start_idx = cint(start) || 0;
		const limit = cint(page_length) || 40;
		return rows.slice(start_idx, start_idx + limit).map((row) => {
			const conversion_missing = Boolean(
				row.conversion_missing || row.conversion_factor == null
			);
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
				price_list_rate: row.price_list_rate,
				currency: row.currency,
				uom: row.uom,
				// Never invent conversion_factor 1 for missing conversions.
				conversion_factor: conversion_missing ? null : row.conversion_factor,
				conversion_missing,
				uoms: row.uoms || [],
				batch_no: row.batch_no,
				serial_no: row.serial_no,
				barcode: row.barcode,
				barcodes: row.barcodes || [],
				ambiguous_barcodes: row.ambiguous_barcodes || [],
				actual_qty: row.actual_qty,
				item_group: row.item_group,
				warehouse: row.warehouse,
				_from_cache: true,
				_from_snapshot: Boolean(loaded.from_snapshot),
			};
		});
	}

	async function cache_recent_orders(invoices, pos_profile) {
		if (!invoices?.length) return 0;
		const cached_at = new Date().toISOString();
		const records = invoices.map((inv) => ({
			id: recent_id(inv.doctype || "POS Invoice", inv.name),
			pos_profile: pos_profile || "",
			doctype: inv.doctype || "POS Invoice",
			name: inv.name,
			nozom_pos_opening_entry: inv.nozom_pos_opening_entry || "",
			customer: inv.customer,
			customer_name: inv.customer_name || inv.customer,
			nozom_order_number: inv.nozom_order_number || "",
			posting_date: inv.posting_date,
			posting_time: inv.posting_time,
			grand_total: inv.grand_total,
			rounded_total: inv.rounded_total,
			paid_amount: inv.paid_amount,
			outstanding_amount: inv.outstanding_amount,
			currency: inv.currency,
			status: inv.status,
			is_return: cint(inv.is_return),
			docstatus: cint(inv.docstatus),
			cached_at,
			_from_cache: true,
		}));
		await db().put_many("recent_orders", records);
		await db().put("meta", {
			id: `recent_orders::${pos_profile || "global"}`,
			pos_profile: pos_profile || "",
			count: records.length,
			cached_at,
		});
		return records.length;
	}

	async function cache_recent_order_doc(doc) {
		if (!doc?.name) return;
		const cached_at = new Date().toISOString();
		await db().put("recent_orders", {
			id: recent_id(doc.doctype, doc.name),
			doctype: doc.doctype,
			name: doc.name,
			nozom_pos_opening_entry: doc.nozom_pos_opening_entry || "",
			customer: doc.customer,
			customer_name: doc.customer_name || doc.customer,
			nozom_order_number: doc.nozom_order_number || "",
			posting_date: doc.posting_date,
			posting_time: doc.posting_time,
			grand_total: doc.grand_total,
			rounded_total: doc.rounded_total,
			paid_amount: doc.paid_amount,
			outstanding_amount: doc.outstanding_amount,
			currency: doc.currency,
			status: doc.status,
			is_return: cint(doc.is_return),
			docstatus: cint(doc.docstatus),
			owner: doc.owner,
			order_notes: doc.order_notes || "",
			items: (doc.items || []).map((row) => ({
				item_code: row.item_code,
				item_name: row.item_name,
				qty: row.qty,
				uom: row.uom,
				rate: row.rate,
				amount: row.amount,
				notes: row.notes || "",
			})),
			payments: (doc.payments || [])
				.filter((p) => flt(p.amount))
				.map((p) => ({
					mode_of_payment: p.mode_of_payment,
					amount: p.amount,
				})),
			taxes: (doc.taxes || []).map((t) => ({
				description: t.description,
				tax_amount_after_discount_amount: t.tax_amount_after_discount_amount,
			})),
			full_doc: true,
			cached_at,
			_from_cache: true,
		});
	}

	async function search_recent_orders({
		search_term = "",
		status = "All",
		pos_profile = "",
		from_date = "",
		to_date = "",
		current_period_only = false,
		pos_opening_entry = "",
	} = {}) {
		const all = await db().get_all("recent_orders");
		const term = (search_term || "").toLowerCase().trim();
		let rows = all.filter((row) => !row._pending_only);

		if (pos_profile) {
			rows = rows.filter((r) => !r.pos_profile || r.pos_profile === pos_profile);
		}

		const is_cancelled = (r) =>
			cint(r.docstatus) === 2 || String(r.status || "") === "Cancelled";

		if (status === "Cancelled") {
			rows = rows.filter(is_cancelled);
		} else if (status === "All") {
			rows = rows.filter((r) => !is_cancelled(r));
		} else if (status && status !== "All") {
			rows = rows.filter((r) => !is_cancelled(r));
			if (status === "Return") {
				rows = rows.filter((r) => cint(r.is_return));
			} else if (status === "Draft") {
				rows = rows.filter((r) => cint(r.docstatus) === 0);
			} else if (status === "Partly Paid" || status === "Unpaid") {
				rows = rows.filter((r) => {
					const total = Math.max(0, Number(r.grand_total || 0));
					const paid = Math.max(0, Number(r.paid_amount || 0));
					const outstanding = Math.max(0, Number(r.outstanding_amount || 0));
					const due = (r.doctype === "POS Invoice" && String(r.status) === "Consolidated")
						? Math.max(0, total - paid) : outstanding;
					if (total <= 0.005 || due <= 0.005 || Number(r.docstatus) === 0 || Number(r.is_return)) return false;
					const partPaid = paid > 0.005 || (total - due) > 0.005;
					return status === "Partly Paid" ? partPaid : !partPaid;
				});
			} else {
				rows = rows.filter((r) => String(r.status || "") === status);
			}
		}

		if (current_period_only) {
			rows = pos_opening_entry ? rows.filter((r) =>
				r.doctype === "POS Invoice" &&
				String(r.nozom_pos_opening_entry || "") === String(pos_opening_entry)
			) : [];
		}

		if (from_date || to_date) {
			rows = rows.filter((r) => {
				const date = String(r.posting_date || "").slice(0, 10);
				if (!date) return false;
				if (from_date && date < from_date) return false;
				if (to_date && date > to_date) return false;
				return true;
			});
		}

		if (term) {
			rows = rows.filter((r) => {
				const hay = `${r.name || ""} ${r.customer || ""} ${r.customer_name || ""} ${
					r.nozom_order_number || ""
				}`.toLowerCase();
				return hay.includes(term);
			});
		}

		rows.sort((a, b) => {
			const da = `${a.posting_date || ""} ${a.posting_time || ""}`;
			const dbv = `${b.posting_date || ""} ${b.posting_time || ""}`;
			return dbv.localeCompare(da);
		});

		return rows;
	}

	async function get_recent_order_doc(doctype, name) {
		const row = await db().get("recent_orders", recent_id(doctype, name));
		if (!row) return null;
		if (row.full_doc || row.items) {
			return {
				doctype: row.doctype,
				name: row.name,
				customer: row.customer,
				customer_name: row.customer_name,
				nozom_order_number: row.nozom_order_number || "",
				posting_date: row.posting_date,
				posting_time: row.posting_time,
				grand_total: row.grand_total,
				rounded_total: row.rounded_total,
				paid_amount: row.paid_amount,
				outstanding_amount: row.outstanding_amount,
				currency: row.currency,
				status: row.status,
				is_return: row.is_return,
				docstatus: row.docstatus,
				owner: row.owner || "",
				order_notes: row.order_notes || "",
				items: row.items || [],
				payments: row.payments || [],
				taxes: row.taxes || [],
				_from_cache: true,
			};
		}
		return {
			...row,
			items: [],
			payments: [],
			taxes: [],
			_from_cache: true,
			_summary_only: true,
		};
	}

	async function get_cache_stats(pos_profile) {
		const all = await db().get_all("items");
		const for_profile = all.filter((row) => row.pos_profile === pos_profile);
		const config = await get_pos_config(pos_profile);
		const queued = await db().count("tx_queue");
		return {
			item_count: for_profile.length,
			config_cached_at: config?.cached_at || null,
			queued_count: queued,
			warehouse: config?.warehouse || config?.settings?.warehouse || null,
		};
	}

	async function put_meta(id, data) {
		await db().put("meta", { id, ...data });
	}

	async function cache_invoice_bootstrap(frm, ctx = {}) {
		if (!frm?.doc) return;
		const pos_profile = ctx.pos_profile || frm.doc.pos_profile;
		const settings = ctx.settings || {};
		const doc = frm.doc;
		const record = {
			id: `invoice_bootstrap::${pos_profile}`,
			type: "invoice_bootstrap",
			pos_profile,
			company: doc.company,
			currency: doc.currency,
			selling_price_list: doc.selling_price_list,
			set_warehouse: doc.set_warehouse || settings.warehouse,
			customer: doc.customer,
			customer_name: doc.customer_name,
			taxes_and_charges: doc.taxes_and_charges,
			taxes: (doc.taxes || []).map((t) => ({
				charge_type: t.charge_type,
				account_head: t.account_head,
				description: t.description,
				rate: flt(t.rate),
				tax_amount: flt(t.tax_amount),
				tax_amount_after_discount_amount: flt(t.tax_amount_after_discount_amount),
				cost_center: t.cost_center,
				included_in_print_rate: cint(t.included_in_print_rate),
			})),
			payments: (doc.payments || [])
				.filter((p) => p.mode_of_payment)
				.map((p) => ({
					mode_of_payment: p.mode_of_payment,
					account: p.account,
					type: p.type,
					default: cint(p.default),
					amount: 0,
				})),
			print_format: frm.pos_print_format || settings.print_format || "",
			set_default_payment: cint(frm.set_default_payment),
			allow_print_before_pay: cint(frm.allow_print_before_pay),
			disable_rounded_total: cint(doc.disable_rounded_total),
			conversion_rate: flt(doc.conversion_rate) || 1,
			cached_at: new Date().toISOString(),
		};
		await db().put("config", record);
		return record;
	}

	async function get_invoice_bootstrap(pos_profile) {
		return db().get("config", `invoice_bootstrap::${pos_profile}`);
	}

	async function cache_item_groups(pos_profile, groups) {
		/**
		 * Legacy UI/group list cache only — never mutates immutable catalog_groups.
		 */
		const cached_at = new Date().toISOString();
		const { scope, parts } = await resolve_scope_key({ pos_profile });
		const records = (groups || []).map((g) => ({
			id: [
				"legacy_group",
				enc_part(parts.site),
				enc_part(parts.user),
				enc_part(parts.company),
				enc_part(pos_profile),
				enc_part(parts.warehouse),
				enc_part(parts.price_list),
				enc_part(g.name),
			].join("!"),
			pos_profile,
			scope_key: scope,
			site: parts.site,
			user: parts.user,
			company: parts.company,
			warehouse: parts.warehouse,
			price_list: parts.price_list,
			name: g.name,
			parent_item_group: g.parent_item_group || "",
			is_group: cint(g.is_group),
			cached_at,
			_legacy_online: true,
			_immutable: false,
		}));
		await db().put_many("item_groups", records);
		await put_meta(`legacy_item_groups::${scope}`, {
			pos_profile,
			scope_key: scope,
			count: records.length,
			cached_at,
			legacy: true,
		});
		return records.length;
	}

	async function get_item_groups(pos_profile, opts = {}) {
		const { scope, parts } = await resolve_scope_key({
			pos_profile,
			price_list: opts.price_list,
			warehouse: opts.warehouse,
			company: opts.company,
		});
		const snap = nozom_pos.offline.catalog_snapshot;
		const meta = await snap?.get_active_meta?.(scope);
		const complete =
			meta &&
			(meta.status === "complete" || meta.completion_status === "complete") &&
			meta.active_snapshot_id;
		if (complete) {
			// Empty complete hierarchy is authoritative — no legacy resurrection.
			const active = (await snap?.get_active_groups?.(scope)) || [];
			return active.sort((a, b) => String(a.name).localeCompare(String(b.name)));
		}
		if (opts.allow_legacy === false) return [];

		const all = await db().get_all("item_groups");
		return all
			.filter((r) =>
				legacy_row_matches_scope(r, { ...parts, pos_profile, price_list: parts.price_list })
			)
			.sort((a, b) => String(a.name).localeCompare(String(b.name)));
	}

	async function cache_customers(pos_profile, customers) {
		const cached_at = new Date().toISOString();
		// Preserve locally-created / pending customers when refreshing the server snapshot.
		const existing = (await db().get_all("customers")).filter((r) => r.pos_profile === pos_profile);
		const local_pending = existing.filter(
			(r) => r.is_local || ["QUEUED", "FAILED", "CONFLICT"].includes(r.sync_status)
		);

		const records = (customers || [])
			.filter((c) => c && c.name)
			.map((c) => ({
				id: `${pos_profile}::${c.name}`,
				pos_profile,
				name: c.name,
				customer: c.name,
				customer_name: c.customer_name || c.name,
				customer_group: c.customer_group || "",
				territory: c.territory || "",
				image: c.image || "",
				mobile_no: c.mobile_no || "",
				email_id: c.email_id || "",
				tax_id: c.tax_id || "",
				address_line1: c.address_line1 || "",
				address_line2: c.address_line2 || "",
				city: c.city || "",
				state: c.state || "",
				pincode: c.pincode || "",
				country: c.country || "",
				primary_address: c.primary_address || c.address_line1 || "",
				server_address_name: c.server_address_name || c.customer_primary_address || null,
				local_address_id: c.local_address_id || null,
				disabled: cint(c.disabled),
				is_local: 0,
				server_customer_name: c.name,
				sync_status: "SYNCED",
				cached_at,
				updated_at: cached_at,
			}));

		const merged = [...records];
		local_pending.forEach((local) => {
			if (!merged.find((r) => r.name === local.name)) {
				merged.push({ ...local, cached_at });
			}
		});

		await db().put_many("customers", merged);
		await put_meta(`customers::${pos_profile}`, {
			pos_profile,
			count: merged.length,
			cached_at,
		});
		return merged.length;
	}

	async function search_customers({ pos_profile, search_term = "", limit = 40 } = {}) {
		if (nozom_pos.offline.customer_store?.search) {
			return nozom_pos.offline.customer_store.search({ pos_profile, search_term, limit });
		}
		const all = await db().get_all("customers");
		const term = (search_term || "").toLowerCase().trim();
		let rows = all.filter((r) => r.pos_profile === pos_profile && !cint(r.disabled));
		if (term) {
			rows = rows.filter((r) => {
				const hay = `${r.name} ${r.customer_name} ${r.mobile_no} ${r.email_id} ${r.tax_id}`.toLowerCase();
				return hay.includes(term);
			});
		}
		return rows.slice(0, limit);
	}

	async function get_customer(pos_profile, name) {
		if (!name) return null;
		return (
			(await db().get("customers", `${pos_profile}::${name}`)) ||
			(await db().get_all("customers")).find((r) => r.name === name) ||
			null
		);
	}

	return {
		save_pos_config,
		get_pos_config,
		cache_items,
		get_cached_item,
		search_items,
		cache_recent_orders,
		cache_recent_order_doc,
		search_recent_orders,
		get_recent_order_doc,
		get_cache_stats,
		put_meta,
		cache_invoice_bootstrap,
		get_invoice_bootstrap,
		cache_item_groups,
		get_item_groups,
		cache_customers,
		search_customers,
		get_customer,
		is_unrestricted_item_group,
		expand_group_names,
		filter_rows_by_item_group,
		resolve_scope_key,
		item_id,
	};
})();

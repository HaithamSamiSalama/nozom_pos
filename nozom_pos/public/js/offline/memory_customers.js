frappe.provide("nozom_pos.offline");

/**
 * Stage 13 — in-memory customer + address indexes.
 * Load once per POS session/scope from the authorized master generation,
 * then overlay local pending customer/address rows without IDB getAll on search.
 */
nozom_pos.offline.memory_customers = (() => {
	let active = null;
	const counters = {
		idb_get_all: 0,
		idb_get_meta: 0,
		loads: 0,
		swaps: 0,
		searches: 0,
		address_lists: 0,
	};

	function reset_counters() {
		Object.keys(counters).forEach((k) => {
			counters[k] = 0;
		});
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

	function normalize_phone(value) {
		// Digits-only search key; original telephone preserved on the row.
		return String(value ?? "").replace(/\D+/g, "");
	}

	function project_customer(row) {
		return {
			name: row.name,
			customer: row.name,
			customer_name: row.customer_name || row.name,
			customer_type: row.customer_type || "Individual",
			customer_group: row.customer_group || "",
			territory: row.territory || "",
			mobile_no: row.mobile_no || "",
			telephone: row.telephone || row.mobile_no || "",
			email_id: row.email_id || "",
			tax_id: row.tax_id || "",
			image: row.image || "",
			customer_primary_address: row.customer_primary_address || "",
			primary_address: row.primary_address || "",
			default_price_list: row.default_price_list || "",
			disabled: cint(row.disabled),
			is_local: cint(row.is_local),
			sync_status: row.sync_status || "SYNCED",
			server_customer_name: row.server_customer_name || null,
			modified: row.modified || "",
			_from_memory: true,
			_from_snapshot: Boolean(row._snapshot || row._immutable),
		};
	}

	function project_address(row) {
		return {
			name: row.name,
			customer: row.customer,
			server_customer_name: row.server_customer_name || row.customer,
			server_address_name: row.server_address_name || row.name,
			address_title: row.address_title || "",
			address_type: row.address_type || "",
			address_line1: row.address_line1 || "",
			address_line2: row.address_line2 || "",
			city: row.city || "",
			state: row.state || "",
			country: row.country || "",
			pincode: row.pincode || "",
			phone: row.phone || "",
			email_id: row.email_id || "",
			mobile_no: row.mobile_no || "",
			recipient_name: row.recipient_name || "",
			nozom_delivery_location_link: row.nozom_delivery_location_link || "",
			display: row.display || "",
			is_primary_address: cint(row.is_primary_address),
			is_shipping_address: cint(row.is_shipping_address),
			disabled: cint(row.disabled),
			is_local: cint(row.is_local),
			sync_status: row.sync_status || "SYNCED",
			_from_memory: true,
			_from_snapshot: Boolean(row._snapshot || row._immutable),
		};
	}

	function index_phone(map, phone, row) {
		const key = normalize_phone(phone);
		if (!key) return;
		if (!map.has(key)) map.set(key, []);
		map.get(key).push(row);
	}

	function build_indexes(customers, addresses, meta, scope) {
		const by_id = new Map();
		const by_normalized_name = new Map();
		const by_phone = new Map();
		const by_email = new Map();
		const by_trn = new Map();
		const by_group = new Map();
		const addresses_by_customer = new Map();
		const ordered = [];

		const sorted = [...(customers || [])].sort((a, b) =>
			String(a.customer_name || a.name || "").localeCompare(
				String(b.customer_name || b.name || ""),
				undefined,
				{ sensitivity: "base" }
			)
		);

		for (const raw of sorted) {
			if (cint(raw.disabled)) continue;
			const row = {
				...raw,
				_norm_name: normalize_text(raw.customer_name || raw.name),
				_norm_email: normalize_text(raw.email_id),
				_norm_trn: normalize_text(raw.tax_id),
				_phone_key: normalize_phone(raw.mobile_no || raw.telephone),
			};
			ordered.push(row);
			by_id.set(row.name, row);

			if (row._norm_name) {
				if (!by_normalized_name.has(row._norm_name)) by_normalized_name.set(row._norm_name, []);
				by_normalized_name.get(row._norm_name).push(row);
			}
			index_phone(by_phone, row.mobile_no, row);
			index_phone(by_phone, row.telephone, row);
			if (row._norm_email) {
				if (!by_email.has(row._norm_email)) by_email.set(row._norm_email, []);
				by_email.get(row._norm_email).push(row);
			}
			if (row._norm_trn) {
				if (!by_trn.has(row._norm_trn)) by_trn.set(row._norm_trn, []);
				by_trn.get(row._norm_trn).push(row);
			}
			const group = String(row.customer_group || "").trim();
			if (group) {
				if (!by_group.has(group)) by_group.set(group, []);
				by_group.get(group).push(row);
			}
		}

		for (const raw of addresses || []) {
			if (cint(raw.disabled)) continue;
			const customer = raw.customer || "";
			if (!customer) continue;
			if (!addresses_by_customer.has(customer)) addresses_by_customer.set(customer, []);
			addresses_by_customer.get(customer).push(raw);
		}
		for (const [customer, rows] of addresses_by_customer.entries()) {
			rows.sort((a, b) => {
				if (cint(a.is_shipping_address) !== cint(b.is_shipping_address)) {
					return cint(b.is_shipping_address) - cint(a.is_shipping_address);
				}
				if (cint(a.is_primary_address) !== cint(b.is_primary_address)) {
					return cint(b.is_primary_address) - cint(a.is_primary_address);
				}
				return String(a.address_title || "").localeCompare(String(b.address_title || ""));
			});
			addresses_by_customer.set(customer, rows);
		}

		active = {
			scope,
			snapshot_id: meta?.active_snapshot_id || meta?.snapshot_id || null,
			content_revision: meta?.content_revision || null,
			eligibility_revision: meta?.eligibility_revision || null,
			meta: meta || null,
			ordered,
			by_id,
			by_normalized_name,
			by_phone,
			by_email,
			by_trn,
			by_group,
			addresses_by_customer,
		};
		counters.swaps += 1;
		return active;
	}

	function is_ready_for_scope(scope) {
		return Boolean(active && active.scope === scope && active.snapshot_id);
	}

	function get_active() {
		return active;
	}

	function clear() {
		active = null;
	}

	async function load_local_overlays(pos_profile) {
		const db = () => nozom_pos.offline.db;
		const [local_customers, local_addresses] = await Promise.all([
			db().get_all("customers"),
			db().get_all("addresses"),
		]);
		counters.idb_get_all += 2;
		const customers = (local_customers || []).filter(
			(r) =>
				r.pos_profile === pos_profile &&
				(r.is_local || ["QUEUED", "FAILED", "CONFLICT"].includes(r.sync_status))
		);
		const addresses = (local_addresses || []).filter(
			(r) =>
				r.pos_profile === pos_profile &&
				(r.is_local || ["QUEUED", "FAILED", "CONFLICT"].includes(r.sync_status))
		);
		return { customers, addresses };
	}

	async function load_from_active_snapshot({ pos_profile, company, settings } = {}) {
		const snap = nozom_pos.offline.customer_snapshot;
		if (!snap?.get_active_generation) {
			throw new Error("customer_snapshot.get_active_generation unavailable");
		}
		const parts = snap.resolve_scope_parts_async
			? await snap.resolve_scope_parts_async({ pos_profile, company, settings })
			: snap.resolve_scope_parts({ pos_profile, company, settings });
		const scope = snap.scope_key(parts);
		counters.idb_get_meta += 1;
		counters.idb_get_all += 2;
		const generation = await snap.get_active_generation(scope);
		if (!generation.complete) {
			clear();
			return { ok: false, reason: generation.reason || "incomplete" };
		}
		const overlays = await load_local_overlays(pos_profile);
		const by_name = new Map();
		(generation.customers || []).forEach((c) => by_name.set(c.name, c));
		(overlays.customers || []).forEach((c) => by_name.set(c.name, { ...c, _overlay: true }));

		const addr_map = new Map();
		(generation.addresses || []).forEach((a) => {
			addr_map.set(`${a.name}::${a.customer}`, a);
		});
		(overlays.addresses || []).forEach((a) => {
			addr_map.set(`${a.name}::${a.customer}`, { ...a, _overlay: true });
		});

		counters.loads += 1;
		build_indexes([...by_name.values()], [...addr_map.values()], generation.meta, scope);
		return { ok: true, scope, catalog: active };
	}

	function search({ search_term = "", limit = 40, customer_group = "" } = {}) {
		counters.searches += 1;
		if (!active) return { ready: false, customers: [] };
		const term_raw = String(search_term || "");
		const term = normalize_text(term_raw);
		const phone_term = normalize_phone(term_raw);
		let rows = active.ordered;

		if (customer_group) {
			rows = rows.filter((r) => String(r.customer_group || "") === String(customer_group));
		}

		if (term || phone_term) {
			const hits = new Map();
			const add = (list) => {
				(list || []).forEach((r) => hits.set(r.name, r));
			};
			if (term && active.by_id.has(term_raw.trim())) {
				add([active.by_id.get(term_raw.trim())]);
			}
			if (phone_term && active.by_phone.has(phone_term)) {
				add(active.by_phone.get(phone_term));
			}
			if (term && active.by_trn.has(term)) add(active.by_trn.get(term));
			if (term && active.by_email.has(term)) add(active.by_email.get(term));
			if (term) {
				for (const [nname, list] of active.by_normalized_name.entries()) {
					if (nname.includes(term)) add(list);
				}
				for (const row of rows) {
					if (hits.has(row.name)) continue;
					const hay = normalize_text(
						`${row.name} ${row.customer_name} ${row.mobile_no} ${row.telephone} ${row.email_id} ${row.tax_id}`
					);
					if (hay.includes(term)) hits.set(row.name, row);
				}
			}
			rows = [...hits.values()].sort((a, b) =>
				String(a.customer_name || "").localeCompare(String(b.customer_name || ""), undefined, {
					sensitivity: "base",
				})
			);
		}

		const limit_n = cint(limit) || 40;
		return {
			ready: true,
			customers: rows.slice(0, limit_n).map(project_customer),
			total: rows.length,
		};
	}

	function get(name) {
		if (!active || !name) return null;
		const row = active.by_id.get(name);
		return row ? project_customer(row) : null;
	}

	function list_addresses(customer, { search = "", limit = 100 } = {}) {
		counters.address_lists += 1;
		if (!active || !customer) return { ready: false, addresses: [] };
		let rows = active.addresses_by_customer.get(customer) || [];
		const term = normalize_text(search);
		if (term) {
			rows = rows.filter((r) => {
				const hay = normalize_text(
					`${r.address_title} ${r.display} ${r.city} ${r.phone} ${r.address_line1}`
				);
				return hay.includes(term);
			});
		}
		const limit_n = cint(limit) || 100;
		return {
			ready: true,
			addresses: rows.slice(0, limit_n).map(project_address),
		};
	}

	function upsert_customer(row) {
		if (!active || !row?.name) return null;
		const existing = active.ordered.filter((r) => r.name !== row.name);
		const addresses = [];
		for (const list of active.addresses_by_customer.values()) addresses.push(...list);
		existing.push(row);
		build_indexes(existing, addresses, active.meta, active.scope);
		return project_customer(active.by_id.get(row.name));
	}

	function upsert_address(row) {
		if (!active || !row?.name) return null;
		const customers = [...active.ordered];
		const addresses = [];
		for (const list of active.addresses_by_customer.values()) {
			for (const a of list) {
				if (a.name === row.name && a.customer === row.customer) continue;
				addresses.push(a);
			}
		}
		addresses.push(row);
		build_indexes(customers, addresses, active.meta, active.scope);
		return project_address(row);
	}

	function remove_customer(name) {
		if (!active || !name) return;
		const customers = active.ordered.filter((r) => r.name !== name);
		const addresses = [];
		for (const [cust, list] of active.addresses_by_customer.entries()) {
			if (cust === name) continue;
			addresses.push(...list);
		}
		build_indexes(customers, addresses, active.meta, active.scope);
	}

	function swap_from_rows({ scope, customers, addresses, meta }) {
		build_indexes(customers || [], addresses || [], meta || null, scope);
		return active;
	}

	return {
		reset_counters,
		get_counters,
		is_ready_for_scope,
		get_active,
		clear,
		load_from_active_snapshot,
		search,
		get,
		list_addresses,
		upsert_customer,
		upsert_address,
		remove_customer,
		swap_from_rows,
		normalize_phone,
		normalize_text,
	};
})();

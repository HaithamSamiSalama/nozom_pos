frappe.provide("nozom_pos.offline");

/**
 * Multi-address cache + offline create/update queue for NOZOM POS.
 * Local IDs: LOC-ADDR-<uuid>
 * Never invents ERPNext Address names.
 */
nozom_pos.offline.address_store = (() => {
	const db = () => nozom_pos.offline.db;
	const LOCAL_PREFIX = "LOC-ADDR-";
	const FIELD = "nozom_delivery_location_link";

	function uuid() {
		if (window.crypto?.randomUUID) return window.crypto.randomUUID();
		return `${Date.now()}-${frappe.utils.get_random(12)}`;
	}

	function is_local_id(name) {
		return Boolean(name && String(name).startsWith(LOCAL_PREFIX));
	}

	function new_local_id() {
		return `${LOCAL_PREFIX}${uuid()}`;
	}

	function sanitize_location(url) {
		return nozom_pos.offline.qr?.sanitize?.(url) || "";
	}

	function format_display(a = {}) {
		const parts = [a.address_line1, a.address_line2, a.city, a.state, a.pincode, a.country]
			.map((v) => cstr(v || "").trim())
			.filter(Boolean);
		return parts.join(", ");
	}

	function encode_part(value) {
		return encodeURIComponent(String(value ?? "")).replace(/[!'()*]/g, (c) =>
			`%${c.charCodeAt(0).toString(16).toUpperCase()}`
		);
	}

	function resolve_overlay_scope(pos_profile, extra = {}) {
		const settings = window.cur_pos?.settings || {};
		return {
			site: extra.site || frappe.boot?.sitename || window.location?.hostname || "",
			user: extra.user || frappe.session?.user || "",
			company: extra.company || window.cur_pos?.company || settings.company || "",
			pos_profile: pos_profile || extra.pos_profile || "",
		};
	}

	function scoped_overlay_id(parts, name) {
		return [
			"v1o",
			encode_part(parts.site),
			encode_part(parts.user),
			encode_part(parts.company),
			encode_part(parts.pos_profile),
			encode_part(name),
		].join("!");
	}

	function legacy_overlay_id(pos_profile, name) {
		return `${pos_profile}::${name}`;
	}

	function row_visible_to_session(row) {
		if (!row) return false;
		const session_user = frappe.session?.user || "";
		if (row.user && session_user && row.user !== session_user) return false;
		if (row.created_by && session_user && row.created_by !== session_user) {
			const pending =
				cint(row.is_local) || ["QUEUED", "FAILED", "CONFLICT"].includes(row.sync_status);
			if (pending) return false;
		}
		return true;
	}

	function normalize(addr, pos_profile) {
		const name = addr.name || addr.server_address_name || addr.local_address_id;
		const customer = addr.customer || addr.link_name || addr.local_customer_id || "";
		const location = sanitize_location(
			addr[FIELD] || addr.nozom_delivery_location_link || addr.delivery_location_link || ""
		);
		const display = cstr(addr.display || addr.address_display || "").trim() || format_display(addr);
		const scope = resolve_overlay_scope(pos_profile, addr);

		return {
			id: scoped_overlay_id(scope, name),
			legacy_id: legacy_overlay_id(pos_profile, name),
			site: scope.site,
			user: scope.user,
			company: scope.company,
			pos_profile,
			name,
			customer,
			local_customer_id: nozom_pos.offline.customer_store?.is_local_id?.(customer)
				? customer
				: addr.local_customer_id || null,
			server_customer_name:
				addr.server_customer_name ||
				(nozom_pos.offline.customer_store?.is_local_id?.(customer) ? null : customer),
			address_title: cstr(addr.address_title || "").trim() || __("Address"),
			address_line1: cstr(addr.address_line1 || "").trim(),
			address_line2: cstr(addr.address_line2 || "").trim(),
			city: cstr(addr.city || "").trim(),
			state: cstr(addr.state || "").trim(),
			pincode: cstr(addr.pincode || "").trim(),
			country: cstr(addr.country || "").trim(),
			phone: cstr(addr.phone || "").trim(),
			mobile_no: cstr(addr.mobile_no || addr.nozom_mobile_no || "").trim(),
			recipient_name: cstr(
				addr.recipient_name || addr.nozom_recipient_name || ""
			).trim(),
			nozom_delivery_location_link: location,
			display,
			is_primary_address: cint(addr.is_primary_address),
			is_shipping_address: cint(addr.is_shipping_address),
			is_local: is_local_id(name) || cint(addr.is_local) === 1,
			server_address_name: addr.server_address_name || (is_local_id(name) ? null : name),
			local_address_id: is_local_id(name) ? name : addr.local_address_id || null,
			sync_status: addr.sync_status || (is_local_id(name) ? "QUEUED" : "SYNCED"),
			modified: addr.modified || addr.updated_at || new Date().toISOString(),
			cached_at: addr.cached_at || new Date().toISOString(),
			updated_at: addr.updated_at || new Date().toISOString(),
			created_at: addr.created_at || new Date().toISOString(),
			created_by: addr.created_by || frappe.session.user,
			last_error: addr.last_error || null,
			server_modified: addr.server_modified || null,
		};
	}

	function to_payload(record) {
		return {
			local_address_id: record.local_address_id || (is_local_id(record.name) ? record.name : null),
			server_address_name: record.server_address_name || (!is_local_id(record.name) ? record.name : null),
			local_customer_id: record.local_customer_id || null,
			server_customer_name: record.server_customer_name || null,
			customer: record.customer,
			address_title: record.address_title,
			address_line1: record.address_line1,
			address_line2: record.address_line2,
			city: record.city,
			state: record.state,
			pincode: record.pincode,
			country: record.country,
			phone: record.phone,
			mobile_no: record.mobile_no,
			recipient_name: record.recipient_name || "",
			nozom_delivery_location_link: record.nozom_delivery_location_link,
			is_primary_address: record.is_primary_address,
			is_shipping_address: record.is_shipping_address,
			server_modified: record.server_modified || null,
		};
	}

	async function upsert(pos_profile, addr) {
		const record = normalize(addr, pos_profile);
		await db().put("addresses", record);
		try {
			nozom_pos.offline.memory_customers?.upsert_address?.(record);
		} catch (e) {
			/* memory overlay is best-effort */
		}
		return record;
	}

	async function get(pos_profile, name) {
		if (!name) return null;
		const scope = resolve_overlay_scope(pos_profile);
		const scoped = await db().get("addresses", scoped_overlay_id(scope, name));
		if (scoped && row_visible_to_session(scoped)) {
			const pending =
				cint(scoped.is_local) ||
				["QUEUED", "FAILED", "CONFLICT"].includes(scoped.sync_status);
			if (pending || !cint(scoped.disabled)) {
				return scoped;
			}
		}
		const legacy = await db().get("addresses", legacy_overlay_id(pos_profile, name));
		if (legacy && row_visible_to_session(legacy)) {
			const pending =
				cint(legacy.is_local) ||
				["QUEUED", "FAILED", "CONFLICT"].includes(legacy.sync_status);
			if (pending) return legacy;
		}
		const mem = nozom_pos.offline.memory_customers;
		const snap = nozom_pos.offline.customer_snapshot;
		if (mem?.list_addresses && snap?.resolve_scope_parts) {
			const settings = window.cur_pos?.settings || {};
			const parts = snap.resolve_scope_parts({
				pos_profile,
				company: window.cur_pos?.company || settings.company || "",
				settings,
			});
			const mem_scope = snap.scope_key(parts);
			if (mem.is_ready_for_scope?.(mem_scope)) {
				const active = mem.get_active?.();
				const map = active?.addresses_by_customer;
				if (map) {
					for (const rows of map.values()) {
						const hit = (rows || []).find((r) => r.name === name && !cint(r.disabled));
						if (hit) {
							return {
								...hit,
								pos_profile,
								site: scope.site,
								user: scope.user,
								company: scope.company,
								id: scoped_overlay_id(scope, name),
								_from_snapshot: true,
							};
						}
					}
				}
			}
		}
		return null;
	}

	async function list_for_customer(pos_profile, customer, { search = "" } = {}) {
		if (!customer) return [];
		const mem = nozom_pos.offline.memory_customers;
		const snap = nozom_pos.offline.customer_snapshot;
		if (mem?.list_addresses && snap?.resolve_scope_parts) {
			const settings = window.cur_pos?.settings || {};
			const parts = snap.resolve_scope_parts({
				pos_profile,
				company: window.cur_pos?.company || settings.company || "",
				settings,
			});
			const scope = snap.scope_key(parts);
			if (mem.is_ready_for_scope?.(scope)) {
				const result = mem.list_addresses(customer, { search });
				return result.addresses || [];
			}
		}
		// Memory not ready: only pending local addresses for this full overlay scope.
		const all = await db().get_all("addresses");
		const term = (search || "").toLowerCase().trim();
		const scope = resolve_overlay_scope(pos_profile);
		let rows = all.filter((r) => {
			if (r.pos_profile !== pos_profile || r.customer !== customer || cint(r.disabled)) {
				return false;
			}
			if (r.site && r.site !== scope.site) return false;
			if (r.company && r.company !== scope.company) return false;
			if (r.user && r.user !== scope.user) return false;
			if (!(cint(r.is_local) || ["QUEUED", "FAILED", "CONFLICT"].includes(r.sync_status))) {
				return false;
			}
			return row_visible_to_session(r);
		});
		if (term) {
			rows = rows.filter((r) => {
				const hay =
					`${r.address_title} ${r.display} ${r.city} ${r.phone} ${r.address_line1}`.toLowerCase();
				return hay.includes(term);
			});
		}
		rows.sort((a, b) => {
			if (cint(a.is_shipping_address) !== cint(b.is_shipping_address)) {
				return cint(b.is_shipping_address) - cint(a.is_shipping_address);
			}
			if (cint(a.is_primary_address) !== cint(b.is_primary_address)) {
				return cint(b.is_primary_address) - cint(a.is_primary_address);
			}
			return String(a.address_title || "").localeCompare(String(b.address_title || ""));
		});
		return rows;
	}

	async function pick_default(pos_profile, customer, preferred_name = null) {
		const rows = await list_for_customer(pos_profile, customer);
		if (!rows.length) return null;
		if (preferred_name) {
			const preferred = rows.find((r) => r.name === preferred_name);
			if (preferred) return preferred;
		}
		return (
			rows.find((r) => cint(r.is_shipping_address)) ||
			rows.find((r) => cint(r.is_primary_address)) ||
			rows[0]
		);
	}

	async function cache_many(pos_profile, customer, addresses) {
		const cached_at = new Date().toISOString();
		const existing = await list_for_customer(pos_profile, customer);
		const local_pending = existing.filter(
			(r) => r.is_local || ["QUEUED", "FAILED", "CONFLICT"].includes(r.sync_status)
		);

		const records = (addresses || [])
			.filter((a) => a && (a.name || a.address_line1))
			.map((a) =>
				normalize(
					{
						...a,
						customer,
						server_customer_name: customer,
						cached_at,
					},
					pos_profile
				)
			);

		const merged = [...records];
		local_pending.forEach((local) => {
			if (!merged.find((r) => r.name === local.name)) {
				merged.push({ ...local, cached_at });
			}
		});

		await db().put_many("addresses", merged);
		return merged.length;
	}

	async function create_local(pos_profile, customer, data = {}) {
		const line1 = cstr(data.address_line1 || "").trim();
		if (!customer) throw new Error(__("Customer is required."));
		if (!line1) throw new Error(__("Address Line 1 is required."));

		const location = sanitize_location(data.nozom_delivery_location_link || data.delivery_location_link);
		if (cstr(data.nozom_delivery_location_link || data.delivery_location_link || "").trim() && !location) {
			throw new Error(__("Delivery Location Link must be an http:// or https:// URL."));
		}

		const local_id = new_local_id();
		const now = new Date().toISOString();
		const is_local_customer = nozom_pos.offline.customer_store?.is_local_id?.(customer);

		const record = await upsert(pos_profile, {
			name: local_id,
			customer,
			local_customer_id: is_local_customer ? customer : null,
			server_customer_name: is_local_customer ? null : customer,
			address_title: cstr(data.address_title || "").trim() || __("Address"),
			address_line1: line1,
			address_line2: cstr(data.address_line2 || "").trim(),
			city: cstr(data.city || "").trim() || line1,
			state: cstr(data.state || "").trim(),
			pincode: cstr(data.pincode || "").trim(),
			country: cstr(data.country || "").trim(),
			phone: (() => {
				const assert = nozom_pos.offline.customer_store?.assert_valid_optional_phone;
				return assert ? assert(data.phone) : cstr(data.phone || "").trim();
			})(),
			mobile_no: (() => {
				const assert = nozom_pos.offline.customer_store?.assert_valid_optional_phone;
				return assert ? assert(data.mobile_no) : cstr(data.mobile_no || "").trim();
			})(),
			recipient_name: cstr(data.recipient_name || "").trim(),
			nozom_delivery_location_link: location,
			is_primary_address: cint(data.is_primary_address),
			is_shipping_address: cint(data.is_shipping_address) || 1,
			is_local: 1,
			sync_status: "QUEUED",
			created_at: now,
			updated_at: now,
		});

		await db().put("address_queue", {
			id: local_id,
			local_address_id: local_id,
			pos_profile,
			action: "CREATE",
			payload: to_payload(record),
			idempotency_key: `addr:${pos_profile}:${local_id}`,
			status: "QUEUED",
			retry_count: 0,
			last_error: null,
			error_code: null,
			server_address_name: null,
			created_at: now,
			updated_at: now,
			created_by: frappe.session.user,
		});

		return record;
	}

	async function update_local(pos_profile, name, patch = {}) {
		const current = await get(pos_profile, name);
		if (!current) throw new Error(__("Address not found in local cache."));

		if (patch.nozom_delivery_location_link != null || patch.delivery_location_link != null) {
			const raw = patch.nozom_delivery_location_link ?? patch.delivery_location_link;
			const sanitized = sanitize_location(raw);
			if (cstr(raw || "").trim() && !sanitized) {
				throw new Error(__("Delivery Location Link must be an http:// or https:// URL."));
			}
			patch.nozom_delivery_location_link = sanitized;
		}

		const assert_phone = nozom_pos.offline.customer_store?.assert_valid_optional_phone;
		if (assert_phone) {
			if (Object.prototype.hasOwnProperty.call(patch, "phone")) {
				patch.phone = assert_phone(patch.phone);
			}
			if (Object.prototype.hasOwnProperty.call(patch, "mobile_no")) {
				patch.mobile_no = assert_phone(patch.mobile_no);
			}
		}

		const next = {
			...current,
			...patch,
			name: current.name,
			customer: current.customer,
			display: undefined,
			updated_at: new Date().toISOString(),
			sync_status: "QUEUED",
		};
		next.display = format_display(next);
		const saved = await upsert(pos_profile, next);

		const queue_id = `addr-upd:${current.name}:${Date.now()}`;
		await db().put("address_queue", {
			id: queue_id,
			local_address_id: current.local_address_id || current.name,
			pos_profile,
			action: "UPDATE",
			payload: {
				...to_payload(saved),
				server_modified: current.server_modified || current.modified || null,
			},
			idempotency_key: `addr-upd:${pos_profile}:${current.name}:${queue_id}`,
			status: "QUEUED",
			retry_count: 0,
			last_error: null,
			server_address_name: current.server_address_name || null,
			created_at: new Date().toISOString(),
			updated_at: new Date().toISOString(),
			created_by: frappe.session.user,
		});

		return saved;
	}

	function is_permanent_failure(row) {
		if (!row) return false;
		if (row.status === "CONFLICT") return true;
		if (row.permanent) return true;
		if (row.error_code === "VALIDATION_FAILED") return true;
		return false;
	}

	async function list_ready(limit = 20) {
		const all = await db().get_all("address_queue");
		return all
			.filter((r) => ["QUEUED", "FAILED"].includes(r.status) && !is_permanent_failure(r))
			.sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")))
			.slice(0, limit);
	}

	async function counts() {
		const all = await db().get_all("address_queue");
		const out = { queued: 0, failed: 0, conflicts: 0, syncing: 0, synced: 0 };
		for (const r of all || []) {
			if (r.status === "QUEUED") out.queued += 1;
			else if (r.status === "FAILED" && !is_permanent_failure(r)) out.failed += 1;
			else if (r.status === "CONFLICT" || is_permanent_failure(r)) out.conflicts += 1;
			else if (r.status === "SYNCING") out.syncing += 1;
			else if (r.status === "SYNCED") out.synced += 1;
		}
		return out;
	}

	async function mark_synced(queue_row, server_address_name, extra = {}) {
		await db().put("address_queue", {
			...queue_row,
			status: "SYNCED",
			server_address_name,
			last_error: null,
			updated_at: new Date().toISOString(),
			synced_at: new Date().toISOString(),
		});

		const cached = await get(queue_row.pos_profile, queue_row.local_address_id);
		if (cached) {
			await upsert(queue_row.pos_profile, {
				...cached,
				server_address_name,
				server_customer_name: extra.server_customer_name || cached.server_customer_name,
				customer: extra.server_customer_name || cached.server_customer_name || cached.customer,
				sync_status: "SYNCED",
				server_modified: extra.modified || null,
				last_error: null,
			});
		}

		if (server_address_name && server_address_name !== queue_row.local_address_id) {
			await upsert(queue_row.pos_profile, {
				...(cached || {}),
				name: server_address_name,
				server_address_name,
				customer: extra.server_customer_name || cached?.server_customer_name || cached?.customer,
				is_local: 0,
				sync_status: "SYNCED",
				server_modified: extra.modified || null,
			});
		}
	}

	async function mark_failed(queue_row, message, conflict = false, extra = {}) {
		const permanent =
			Boolean(conflict) ||
			extra.permanent ||
			extra.error_code === "VALIDATION_FAILED" ||
			queue_row?.error_code === "VALIDATION_FAILED";
		const error_code =
			extra.error_code ||
			(permanent ? "VALIDATION_FAILED" : null) ||
			queue_row?.error_code ||
			null;
		await db().put("address_queue", {
			...queue_row,
			status: permanent ? "CONFLICT" : "FAILED",
			last_error: message,
			error_code,
			permanent: permanent || Boolean(queue_row?.permanent),
			retry_count: cint(queue_row.retry_count) + 1,
			updated_at: new Date().toISOString(),
		});
		const cached = await get(queue_row.pos_profile, queue_row.local_address_id);
		if (cached) {
			await upsert(queue_row.pos_profile, {
				...cached,
				sync_status: permanent ? "CONFLICT" : "FAILED",
				last_error: message,
			});
		}
	}

	async function resolve_server_name(pos_profile, name) {
		if (!name) return null;
		if (!is_local_id(name)) return name;
		const row = await get(pos_profile, name);
		return row?.server_address_name || null;
	}

	function snapshot_from_address(addr, customer_info = {}) {
		const shared = nozom_pos.customer_address;

		if (!addr) {
			return {
				customer_address: "",
				address_display: "",
				shipping_address_name: "",
				shipping_address: "",
				contact_mobile: cstr(customer_info.mobile_no || "").trim(),
				nozom_address_title_snapshot: "",
				nozom_recipient_name_snapshot: "",
				nozom_customer_phone_snapshot: cstr(customer_info.mobile_no || "").trim(),
				nozom_delivery_location_link_snapshot: "",
				nozom_fulfillment_method: shared?.FULFILLMENT_DELIVERY || "Delivery",
				_selected_address: null,
				_local_address_id: null,
			};
		}

		if (shared?.is_pickup_selection?.(addr.name)) {
			return shared.snapshot_pickup(customer_info);
		}

		const phone = shared?.delivery_contact_phone?.(addr, customer_info) || "";
		const display = addr.display || format_display(addr);
		const title = cstr(addr.address_title || "").trim();
		const recipient = cstr(
			addr.recipient_name || addr.nozom_recipient_name || ""
		).trim();
		const location = sanitize_location(addr.nozom_delivery_location_link);
		const ref = addr.server_address_name || (!is_local_id(addr.name) ? addr.name : "");

		return {
			customer_address: ref || "",
			address_display: display,
			shipping_address_name: ref || "",
			shipping_address: display,
			contact_mobile: phone,
			nozom_address_title_snapshot: title,
			nozom_recipient_name_snapshot: recipient,
			nozom_customer_phone_snapshot: phone,
			nozom_delivery_location_link_snapshot: location,
			nozom_fulfillment_method: shared?.FULFILLMENT_DELIVERY || "Delivery",
			_selected_address: addr.name,
			_local_address_id: is_local_id(addr.name) ? addr.name : addr.local_address_id || null,
			selected_address_title: title,
			selected_address_display: display,
			selected_address_phone: phone,
			selected_location_link: location,
		};
	}

	return {
		LOCAL_PREFIX,
		FIELD,
		is_local_id,
		new_local_id,
		normalize,
		format_display,
		sanitize_location,
		upsert,
		get,
		list_for_customer,
		pick_default,
		cache_many,
		create_local,
		update_local,
		list_ready,
		counts,
		is_permanent_failure,
		mark_synced,
		mark_failed,
		resolve_server_name,
		snapshot_from_address,
	};
})();

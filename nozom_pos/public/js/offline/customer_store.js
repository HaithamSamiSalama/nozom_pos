frappe.provide("nozom_pos.offline");

/**
 * Local customer cache + offline create/update queue.
 * Local IDs look like LOC-CUST-<uuid> — never invent ERPNext Customer names.
 * Address is stored on the customer cache row and synced after Customer (dependency-aware).
 */
nozom_pos.offline.customer_store = (() => {
	const db = () => nozom_pos.offline.db;
	const LOCAL_PREFIX = "LOC-CUST-";
	const LOCAL_ADDR_PREFIX = "LOC-ADDR-";
	/** Mirror frappe.utils.PHONE_NUMBER_PATTERN (Data options Phone). */
	const PHONE_NUMBER_PATTERN = /^([0-9\ \+\_\-\,\.\*\#\(\)]){1,20}$/;

	function uuid() {
		if (window.crypto?.randomUUID) return window.crypto.randomUUID();
		return `${Date.now()}-${frappe.utils.get_random(12)}`;
	}

	function is_valid_phone(value) {
		const v = cstr(value || "").trim();
		if (!v) return true; // optional
		if (typeof window.validate_phone === "function") {
			try {
				return Boolean(window.validate_phone(v));
			} catch (e) {
				/* fall through to regex */
			}
		}
		return PHONE_NUMBER_PATTERN.test(v);
	}

	function assert_valid_optional_phone(value) {
		const v = cstr(value || "").trim();
		if (!v) return "";
		if (!is_valid_phone(v)) {
			const err = new Error(__("{0} is not a valid Phone Number", [v]));
			err.nozom_phone_invalid = true;
			err.nozom_local_validation = true;
			throw err;
		}
		return v;
	}

	function scrub_invalid_optional_phone(value) {
		const v = cstr(value || "").trim();
		if (!v) return { value: "", scrubbed: false };
		if (is_valid_phone(v)) return { value: v, scrubbed: false };
		return { value: "", scrubbed: true, previous: v };
	}

	function is_local_id(name) {
		return Boolean(name && String(name).startsWith(LOCAL_PREFIX));
	}

	function new_local_id() {
		return `${LOCAL_PREFIX}${uuid()}`;
	}

	function new_local_address_id() {
		return `${LOCAL_ADDR_PREFIX}${uuid()}`;
	}

	function format_primary_address(c = {}) {
		if (c.primary_address) return cstr(c.primary_address).trim();
		return [c.address_line1, c.address_line2, c.city, c.state, c.pincode, c.country]
			.map((v) => cstr(v || "").trim())
			.filter(Boolean)
			.join(", ");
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

	function normalize_customer(c, pos_profile) {
		const name = c.name || c.customer || c.local_customer_id;
		const address_line1 = cstr(c.address_line1 || "").trim();
		const primary_address = format_primary_address(c) || address_line1;
		const local_address_id =
			c.local_address_id ||
			(address_line1 || primary_address ? c.local_address_id || null : null);
		const scope = resolve_overlay_scope(pos_profile, c);
		const scoped_id = scoped_overlay_id(scope, name);
		const legacy_id = legacy_overlay_id(pos_profile, name);

		return {
			id: scoped_id,
			legacy_id,
			scope_key: scoped_id.split("!").slice(0, 5).join("!"),
			site: scope.site,
			user: scope.user,
			company: scope.company,
			pos_profile,
			name,
			customer: name,
			customer_name: c.customer_name || name,
			customer_group: c.customer_group || "",
			territory: c.territory || "",
			image: c.image || "",
			mobile_no: c.mobile_no || "",
			email_id: c.email_id || "",
			tax_id: c.tax_id || "",
			address_line1,
			address_line2: cstr(c.address_line2 || "").trim(),
			city: cstr(c.city || "").trim(),
			state: cstr(c.state || "").trim(),
			pincode: cstr(c.pincode || "").trim(),
			country: cstr(c.country || "").trim(),
			primary_address,
			local_address_id: local_address_id || null,
			server_address_name: c.server_address_name || null,
			disabled: cint(c.disabled),
			is_local: is_local_id(name) || cint(c.is_local) === 1,
			server_customer_name: c.server_customer_name || (is_local_id(name) ? null : name),
			sync_status: c.sync_status || (is_local_id(name) ? "QUEUED" : "SYNCED"),
			cached_at: c.cached_at || new Date().toISOString(),
			updated_at: c.updated_at || new Date().toISOString(),
			created_at: c.created_at || new Date().toISOString(),
			created_by: c.created_by || frappe.session.user,
			last_error: c.last_error || null,
		};
	}

	function address_payload_from_record(record) {
		return {
			local_address_id: record.local_address_id || null,
			server_address_name: record.server_address_name || null,
			address_line1: record.address_line1 || "",
			address_line2: record.address_line2 || "",
			city: record.city || "",
			state: record.state || "",
			pincode: record.pincode || "",
			country: record.country || "",
			primary_address: record.primary_address || "",
		};
	}

	async function upsert_cached(pos_profile, customer) {
		const record = normalize_customer(customer, pos_profile);
		await db().put("customers", record);
		try {
			nozom_pos.offline.memory_customers?.upsert_customer?.(record);
		} catch (e) {
			/* memory overlay is best-effort */
		}
		return record;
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

	async function get(pos_profile, name) {
		if (!name) return null;
		const scope = resolve_overlay_scope(pos_profile);
		const scoped = await db().get("customers", scoped_overlay_id(scope, name));
		if (scoped && row_visible_to_session(scoped)) {
			const pending =
				cint(scoped.is_local) ||
				["QUEUED", "FAILED", "CONFLICT"].includes(scoped.sync_status);
			if (pending || !cint(scoped.disabled)) {
				return scoped;
			}
		}
		// Legacy profile-only key: only same-user pending queues; never delete legacy rows.
		const legacy = await db().get("customers", legacy_overlay_id(pos_profile, name));
		if (legacy && row_visible_to_session(legacy)) {
			const pending =
				cint(legacy.is_local) ||
				["QUEUED", "FAILED", "CONFLICT"].includes(legacy.sync_status);
			if (pending) return legacy;
		}
		// Snapshot-only masters: serve from memory index (scoped) so edits work.
		const mem = nozom_pos.offline.memory_customers;
		const snap = nozom_pos.offline.customer_snapshot;
		if (mem?.get && snap?.resolve_scope_parts) {
			const settings = window.cur_pos?.settings || {};
			const parts = snap.resolve_scope_parts({
				pos_profile,
				company: window.cur_pos?.company || settings.company || "",
				settings,
			});
			const mem_scope = snap.scope_key(parts);
			if (mem.is_ready_for_scope?.(mem_scope)) {
				const row = mem.get(name);
				if (row && !cint(row.disabled)) {
					return {
						...row,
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
		return null;
	}

	async function resolve_server_name(pos_profile, name) {
		if (!name) return null;
		if (!is_local_id(name)) return name;
		const row = await get(pos_profile, name);
		return row?.server_customer_name || null;
	}

	async function search({ pos_profile, search_term = "", limit = 40 } = {}) {
		const mem = nozom_pos.offline.memory_customers;
		const snap = nozom_pos.offline.customer_snapshot;
		if (mem?.search && snap?.resolve_scope_parts) {
			const settings = window.cur_pos?.settings || {};
			const parts = snap.resolve_scope_parts({
				pos_profile,
				company: window.cur_pos?.company || settings.company || "",
				settings,
			});
			const scope = snap.scope_key(parts);
			if (mem.is_ready_for_scope?.(scope)) {
				const result = mem.search({ search_term, limit });
				return result.customers || [];
			}
		}
		// Memory not ready: only expose pending local rows for this full overlay scope.
		const all = await db().get_all("customers");
		const term = (search_term || "").toLowerCase().trim();
		const scope = resolve_overlay_scope(pos_profile);
		let rows = all.filter((r) => {
			if (r.pos_profile !== pos_profile || cint(r.disabled)) return false;
			if (r.site && r.site !== scope.site) return false;
			if (r.company && r.company !== scope.company) return false;
			if (r.user && r.user !== scope.user) return false;
			const pending =
				cint(r.is_local) || ["QUEUED", "FAILED", "CONFLICT"].includes(r.sync_status);
			if (!pending) return false;
			return row_visible_to_session(r);
		});
		if (term) {
			rows = rows.filter((r) => {
				const hay =
					`${r.name} ${r.customer_name} ${r.mobile_no} ${r.email_id} ${r.tax_id} ${r.primary_address} ${r.address_line1}`.toLowerCase();
				return hay.includes(term);
			});
		}
		rows.sort((a, b) => String(a.customer_name || "").localeCompare(String(b.customer_name || "")));
		return rows.slice(0, limit);
	}

	async function create_local(pos_profile, data = {}) {
		const customer_name = cstr(data.customer_name || "").trim();
		if (!customer_name) {
			throw new Error(__("Customer Name is required."));
		}
		const mobile_no = assert_valid_optional_phone(data.mobile_no);
		const local_id = new_local_id();
		const now = new Date().toISOString();
		const record = await upsert_cached(pos_profile, {
			name: local_id,
			customer_name,
			customer_type: data.customer_type || "Individual",
			mobile_no,
			email_id: cstr(data.email_id || "").trim(),
			tax_id: cstr(data.tax_id || "").trim(),
			customer_group: data.customer_group || "",
			territory: data.territory || "",
			is_local: 1,
			sync_status: "QUEUED",
			created_at: now,
			updated_at: now,
			created_by: frappe.session.user,
		});
		// upsert_cached already refreshes memory indexes for immediate search.

		await db().put("customer_queue", {
			id: local_id,
			local_customer_id: local_id,
			pos_profile,
			action: "CREATE",
			payload: {
				local_customer_id: local_id,
				customer_name: record.customer_name,
				customer_type: record.customer_type || "Individual",
				mobile_no: record.mobile_no,
				email_id: record.email_id,
				tax_id: record.tax_id,
				customer_group: record.customer_group,
				territory: record.territory,
			},
			idempotency_key: `cust:${pos_profile}:${local_id}`,
			status: "QUEUED",
			retry_count: 0,
			last_error: null,
			error_code: null,
			server_customer_name: null,
			created_at: now,
			updated_at: now,
			created_by: frappe.session.user,
		});

		return record;
	}

	async function update_local(pos_profile, name, patch = {}) {
		const current = await get(pos_profile, name);
		if (!current) {
			throw new Error(__("Customer not found in local cache."));
		}

		const merged = { ...current, ...patch };
		if (Object.prototype.hasOwnProperty.call(patch, "mobile_no")) {
			merged.mobile_no = assert_valid_optional_phone(patch.mobile_no);
		}

		const next = {
			...merged,
			name: current.name,
			customer: current.name,
			primary_address: format_primary_address(merged),
			updated_at: new Date().toISOString(),
			sync_status: "QUEUED",
		};
		await upsert_cached(pos_profile, next);

		const queue_id = `upd:${current.name}:${Date.now()}`;
		await db().put("customer_queue", {
			id: queue_id,
			local_customer_id: current.name,
			pos_profile,
			action: "UPDATE",
			payload: {
				local_customer_id: current.name,
				server_customer_name:
					current.server_customer_name || (!is_local_id(current.name) ? current.name : null),
				customer_name: next.customer_name,
				customer_type: next.customer_type || "Individual",
				mobile_no: next.mobile_no,
				email_id: next.email_id,
				tax_id: next.tax_id,
				customer_group: next.customer_group,
				territory: next.territory,
			},
			idempotency_key: `cust-upd:${pos_profile}:${current.name}:${queue_id}`,
			status: "QUEUED",
			retry_count: 0,
			last_error: null,
			error_code: null,
			server_customer_name: current.server_customer_name || null,
			created_at: new Date().toISOString(),
			updated_at: new Date().toISOString(),
			created_by: frappe.session.user,
		});

		return next;
	}

	function is_permanent_failure(row) {
		if (!row) return false;
		if (row.status === "CONFLICT") return true;
		if (row.permanent) return true;
		if (row.error_code === "VALIDATION_FAILED") return true;
		return false;
	}

	async function list_ready(limit = 20) {
		const all = await db().get_all("customer_queue");
		return all
			.filter((r) => ["QUEUED", "FAILED"].includes(r.status) && !is_permanent_failure(r))
			.sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")))
			.slice(0, limit);
	}

	async function counts() {
		const all = await db().get_all("customer_queue");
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

	async function mark_synced(queue_row, server_customer_name, extra = {}) {
		await db().put("customer_queue", {
			...queue_row,
			status: "SYNCED",
			server_customer_name,
			last_error: null,
			updated_at: new Date().toISOString(),
			synced_at: new Date().toISOString(),
			server_address_name: extra.server_address_name || queue_row.server_address_name || null,
		});

		const cached = await get(queue_row.pos_profile, queue_row.local_customer_id);
		if (cached) {
			await upsert_cached(queue_row.pos_profile, {
				...cached,
				server_customer_name,
				server_address_name: extra.server_address_name || cached.server_address_name || null,
				sync_status: "SYNCED",
				last_error: null,
			});
		}

		// Also index under server name for future searches while keeping local id
		if (server_customer_name && server_customer_name !== queue_row.local_customer_id) {
			await upsert_cached(queue_row.pos_profile, {
				...(cached || {}),
				name: server_customer_name,
				customer: server_customer_name,
				customer_name: cached?.customer_name || server_customer_name,
				mobile_no: cached?.mobile_no || "",
				email_id: cached?.email_id || "",
				tax_id: cached?.tax_id || "",
				address_line1: cached?.address_line1 || "",
				address_line2: cached?.address_line2 || "",
				city: cached?.city || "",
				state: cached?.state || "",
				pincode: cached?.pincode || "",
				country: cached?.country || "",
				primary_address: cached?.primary_address || "",
				local_address_id: cached?.local_address_id || null,
				server_address_name: extra.server_address_name || cached?.server_address_name || null,
				server_customer_name,
				is_local: 0,
				sync_status: "SYNCED",
			});
			try {
				nozom_pos.offline.memory_customers?.remove_customer?.(queue_row.local_customer_id);
			} catch (e) {
				/* ignore */
			}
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
		await db().put("customer_queue", {
			...queue_row,
			status: permanent ? "CONFLICT" : "FAILED",
			last_error: message,
			error_code,
			permanent: permanent || Boolean(queue_row?.permanent),
			retry_count: cint(queue_row.retry_count) + 1,
			updated_at: new Date().toISOString(),
		});
		const cached = await get(queue_row.pos_profile, queue_row.local_customer_id);
		if (cached) {
			await upsert_cached(queue_row.pos_profile, {
				...cached,
				sync_status: permanent ? "CONFLICT" : "FAILED",
				last_error: message,
			});
		}
	}

	/**
	 * Scrub invalid optional phone on a queued customer and requeue for retry.
	 * Preserves local_customer_id, idempotency_key, and linked invoice identities.
	 */
	async function scrub_phone_and_requeue(queue_row) {
		if (!queue_row) return { scrubbed: false };
		const payload = { ...(queue_row.payload || {}) };
		const scrub = scrub_invalid_optional_phone(payload.mobile_no);
		if (!scrub.scrubbed) return { scrubbed: false };
		payload.mobile_no = "";
		const now = new Date().toISOString();
		await db().put("customer_queue", {
			...queue_row,
			payload,
			status: "QUEUED",
			last_error: null,
			error_code: null,
			permanent: false,
			updated_at: now,
			phone_scrubbed_at: now,
			phone_scrubbed_from: scrub.previous,
		});
		const cached = await get(queue_row.pos_profile, queue_row.local_customer_id);
		if (cached) {
			await upsert_cached(queue_row.pos_profile, {
				...cached,
				mobile_no: "",
				sync_status: "QUEUED",
				last_error: null,
			});
		}
		return { scrubbed: true, previous: scrub.previous };
	}

	async function ensure_invoice_customer(payload) {
		/** Resolve local customer → server name before invoice sync. */
		if (!payload?.customer) return payload;
		if (!is_local_id(payload.customer)) return payload;

		const server = await resolve_server_name(payload.pos_profile, payload.customer);
		if (!server) {
			const err = new Error(
				__("Customer {0} must sync before the invoice.", [payload.customer_name || payload.customer])
			);
			err.nozom_customer_pending = true;
			throw err;
		}
		return {
			...payload,
			customer: server,
			local_customer_id: payload.customer,
			customer_name: payload.customer_name,
		};
	}

	return {
		LOCAL_PREFIX,
		LOCAL_ADDR_PREFIX,
		PHONE_NUMBER_PATTERN,
		is_local_id,
		new_local_id,
		is_valid_phone,
		assert_valid_optional_phone,
		scrub_invalid_optional_phone,
		normalize_customer,
		upsert_cached,
		get,
		search,
		create_local,
		update_local,
		list_ready,
		counts,
		is_permanent_failure,
		mark_synced,
		mark_failed,
		scrub_phone_and_requeue,
		resolve_server_name,
		ensure_invoice_customer,
	};
})();

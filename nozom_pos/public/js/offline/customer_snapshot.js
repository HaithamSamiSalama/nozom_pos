frappe.provide("nozom_pos.offline");

/**
 * Stage 13 — immutable customers + addresses master snapshots.
 * Parallel to catalog_snapshot: lease → download generations → atomic activate.
 * Local pending queues stay in customers/addresses stores, never wiped here.
 */
nozom_pos.offline.customer_snapshot = (() => {
	const SCHEMA_VERSION = 1;
	const PAGE_LENGTH = 100;
	const LEASE_TTL_MS = 120000;
	const in_flight = new Map();

	const db = () => nozom_pos.offline.db;

	function encode_key_part(value) {
		return encodeURIComponent(String(value ?? "")).replace(/[!'()*]/g, (c) =>
			`%${c.charCodeAt(0).toString(16).toUpperCase()}`
		);
	}

	function scope_key({ site, user, company, pos_profile, group_sig }) {
		return [
			"v1c",
			encode_key_part(site || ""),
			encode_key_part(user || ""),
			encode_key_part(company || ""),
			encode_key_part(pos_profile || ""),
			encode_key_part(group_sig || ""),
		].join("!");
	}

	function cstr_safe(value) {
		return value == null ? "" : String(value).trim();
	}

	function site_name() {
		const frappe_obj = (typeof window !== "undefined" && window.frappe) || globalThis.frappe;
		const loc = (typeof window !== "undefined" && window.location) || globalThis.location;
		return frappe_obj?.boot?.sitename || loc?.hostname || "";
	}

	function group_sig_from_settings(settings = {}) {
		// Raw POS Profile child rows may use customer_group (not child row name).
		// Prefer server-confirmed expanded group_sig via persist_group_mapping.
		const groups = Array.isArray(settings.customer_groups) ? settings.customer_groups : [];
		if (!groups.length) return "*";
		return groups
			.map((g) => {
				if (typeof g === "string") return g;
				// Never confuse child-table row.name with Customer Group name.
				return g?.customer_group || g?.name || "";
			})
			.filter(Boolean)
			.sort()
			.join(",");
	}

	function group_map_meta_id({ site, user, company, pos_profile }) {
		return [
			"customers_group_map",
			encode_key_part(site || ""),
			encode_key_part(user || ""),
			encode_key_part(company || ""),
			encode_key_part(pos_profile || ""),
		].join("::");
	}

	async function persist_group_mapping(scope_parts, group_sig) {
		const id = group_map_meta_id(scope_parts);
		await db().put("meta", {
			id,
			type: "customers_group_map",
			site: scope_parts.site,
			user: scope_parts.user,
			company: scope_parts.company,
			pos_profile: scope_parts.pos_profile,
			group_sig: cstr_safe(group_sig),
			updated_at: new Date().toISOString(),
		});
		return group_sig;
	}

	async function load_persisted_group_sig(scope_parts) {
		try {
			const row = await db().get("meta", group_map_meta_id(scope_parts));
			return row?.group_sig ? cstr_safe(row.group_sig) : null;
		} catch (e) {
			return null;
		}
	}

	function resolve_scope_parts({ pos_profile, company, settings, group_sig } = {}) {
		return {
			site: site_name(),
			user: frappe.session?.user || "",
			company: company || settings?.company || "",
			pos_profile: pos_profile || "",
			// Prefer explicit/server-confirmed group_sig over raw profile rows.
			group_sig: group_sig || settings?.__customer_group_sig || group_sig_from_settings(settings || {}),
		};
	}

	async function resolve_scope_parts_async({ pos_profile, company, settings } = {}) {
		const base = {
			site: site_name(),
			user: frappe.session?.user || "",
			company: company || settings?.company || "",
			pos_profile: pos_profile || "",
		};
		const persisted = await load_persisted_group_sig(base);
		return {
			...base,
			group_sig: persisted || settings?.__customer_group_sig || group_sig_from_settings(settings || {}),
		};
	}

	function active_meta_id(scope) {
		return `customers_active::${encode_key_part(scope)}`;
	}
	function download_meta_id(scope) {
		return `customers_download::${encode_key_part(scope)}`;
	}
	function lease_meta_id(scope) {
		return `customers_lease::${encode_key_part(scope)}`;
	}

	function master_customer_id(scope, snapshot_id, name) {
		return ["mcust", encode_key_part(scope), encode_key_part(snapshot_id), encode_key_part(name)].join(
			"!"
		);
	}
	function master_address_id(scope, snapshot_id, name, customer) {
		return [
			"maddr",
			encode_key_part(scope),
			encode_key_part(snapshot_id),
			encode_key_part(name),
			encode_key_part(customer || ""),
		].join("!");
	}

	function new_snapshot_id() {
		const crypto_obj = (typeof window !== "undefined" && window.crypto) || globalThis.crypto;
		if (crypto_obj?.randomUUID) return crypto_obj.randomUUID();
		return `csnap_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
	}

	function assert_scope_identity_compatible(provisional, canonical) {
		// group_sig is server-canonical (expanded nested groups). Raw client
		// settings may differ; never reject on group_sig — persist server value.
		const keys = ["site", "user", "company", "pos_profile"];
		for (const key of keys) {
			const local = cstr_safe(provisional?.[key]);
			const remote = cstr_safe(canonical?.[key]);
			if (local && remote && local !== remote) {
				throw new Error(`Customers scope identity mismatch on ${key}`);
			}
		}
	}

	async function get_active_meta(scope) {
		return db().get("meta", active_meta_id(scope));
	}
	async function get_download_meta(scope) {
		return db().get("meta", download_meta_id(scope));
	}

	async function has_complete_snapshot(scope) {
		const active = await get_active_meta(scope);
		return Boolean(
			active &&
				(active.status === "complete" || active.completion_status === "complete") &&
				active.active_snapshot_id
		);
	}

	function map_customer(row, ctx) {
		const name = row.name || row.customer;
		return {
			id: master_customer_id(ctx.scope, ctx.snapshot_id, name),
			snapshot_id: ctx.snapshot_id,
			scope_key: ctx.scope,
			site: ctx.site,
			user: ctx.user,
			company: ctx.company,
			pos_profile: ctx.pos_profile,
			group_sig: ctx.group_sig,
			content_revision: ctx.content_revision,
			name,
			customer: name,
			customer_name: row.customer_name || name,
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
			modified: row.modified || "",
			cached_at: ctx.cached_at,
			_snapshot: true,
			_immutable: true,
		};
	}

	function map_address(row, ctx) {
		const name = row.name || row.server_address_name;
		const customer = row.customer || row.server_customer_name || "";
		return {
			id: master_address_id(ctx.scope, ctx.snapshot_id, name, customer),
			snapshot_id: ctx.snapshot_id,
			scope_key: ctx.scope,
			site: ctx.site,
			user: ctx.user,
			company: ctx.company,
			pos_profile: ctx.pos_profile,
			group_sig: ctx.group_sig,
			content_revision: ctx.content_revision,
			name,
			customer,
			server_customer_name: customer,
			server_address_name: name,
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
			modified: row.modified || "",
			server_modified: row.server_modified || row.modified || "",
			cached_at: ctx.cached_at,
			_snapshot: true,
			_immutable: true,
		};
	}

	function validate_snapshot_page(page, { ctx, expected_start, kind }) {
		if (!page || typeof page !== "object") {
			throw new Error(`Invalid ${kind} snapshot page`);
		}
		const page_scope = page.scope_key || page.scope?.scope_key;
		if (page_scope && page_scope !== ctx.scope) {
			throw new Error(`${kind} page scope mismatch`);
		}
		const rev = page.content_revision || page.catalog_revision;
		if (rev && ctx.content_revision && String(rev) !== String(ctx.content_revision)) {
			throw new Error(`${kind} page revision mismatch`);
		}
		if (page.schema_version != null && cint(page.schema_version) !== SCHEMA_VERSION) {
			throw new Error(`${kind} page schema mismatch`);
		}
		if (page.start != null && cint(page.start) !== cint(expected_start)) {
			throw new Error(`${kind} page offset mismatch`);
		}
		if (page.total_count != null && kind === "customers") {
			/* total checked after full download */
		}
		return true;
	}

	function assert_unique_page_ids(rows, field, label) {
		const seen = new Set();
		for (const row of rows || []) {
			const id = row?.[field];
			if (!id) throw new Error(`Missing ${label} identity on snapshot page`);
			if (seen.has(id)) throw new Error(`Duplicate ${label} identity on snapshot page: ${id}`);
			seen.add(id);
		}
	}

	async function clear_generation(snapshot_id) {
		if (!snapshot_id) return;
		const [customers, addresses] = await Promise.all([
			db().get_all("master_customers"),
			db().get_all("master_addresses"),
		]);
		const cust_ids = customers.filter((r) => r.snapshot_id === snapshot_id).map((r) => r.id);
		const addr_ids = addresses.filter((r) => r.snapshot_id === snapshot_id).map((r) => r.id);
		if (!cust_ids.length && !addr_ids.length) return;
		await db().with_stores(["master_customers", "master_addresses"], "readwrite", (stores) => {
			cust_ids.forEach((id) => stores.master_customers.delete(id));
			addr_ids.forEach((id) => stores.master_addresses.delete(id));
		});
	}

	async function cleanup_obsolete_generations(scope, keep_ids) {
		const keep = new Set((keep_ids || []).filter(Boolean));
		// Re-read active/download meta inside cleanup so concurrent activation
		// cannot cause deletion of a newly active generation.
		const active = await get_active_meta(scope);
		if (active?.active_snapshot_id) keep.add(active.active_snapshot_id);
		if (active?.previous_snapshot_id) keep.add(active.previous_snapshot_id);
		const download = await get_download_meta(scope);
		if (
			download?.snapshot_id &&
			(download.status === "downloading" ||
				download.status === "failed" ||
				download.completion_status === "partial")
		) {
			keep.add(download.snapshot_id);
		}
		const [customers, addresses] = await Promise.all([
			db().get_all("master_customers"),
			db().get_all("master_addresses"),
		]);
		const active_after = await get_active_meta(scope);
		if (active_after?.active_snapshot_id) keep.add(active_after.active_snapshot_id);
		if (active_after?.previous_snapshot_id) keep.add(active_after.previous_snapshot_id);
		const cust_ids = customers
			.filter((r) => r.scope_key === scope && !keep.has(r.snapshot_id))
			.map((r) => r.id);
		const addr_ids = addresses
			.filter((r) => r.scope_key === scope && !keep.has(r.snapshot_id))
			.map((r) => r.id);
		if (!cust_ids.length && !addr_ids.length) return;
		await db().with_stores(["master_customers", "master_addresses"], "readwrite", (stores) => {
			cust_ids.forEach((id) => stores.master_customers.delete(id));
			addr_ids.forEach((id) => stores.master_addresses.delete(id));
		});
	}

	function acquire_lease_tx(scope, owner_id) {
		const now = Date.now();
		const id = lease_meta_id(scope);
		return db().open().then(
			(database) =>
				new Promise((resolve, reject) => {
					const tx = database.transaction(["meta"], "readwrite");
					const store = tx.objectStore("meta");
					let outcome = null;
					const get_req = store.get(id);
					get_req.onsuccess = () => {
						const existing = get_req.result;
						if (
							existing &&
							existing.owner_id !== owner_id &&
							cint(existing.expires_at) >= now
						) {
							outcome = { ok: false, reason: "held" };
							return;
						}
						const fencing_token = cint(existing?.fencing_token) + 1;
						const lease = {
							id,
							type: "customers_lease",
							scope_key: scope,
							owner_id,
							fencing_token,
							acquired_at: now,
							expires_at: now + LEASE_TTL_MS,
						};
						store.put(lease);
						outcome = { ok: true, lease };
					};
					tx.oncomplete = () => resolve(outcome || { ok: false, reason: "unknown" });
					tx.onerror = () => reject(tx.error || new Error("lease tx failed"));
					tx.onabort = () => reject(tx.error || new Error("lease tx aborted"));
				})
		);
	}

	function assert_lease_still_held(scope, lease) {
		if (!lease?.owner_id) return Promise.resolve();
		const now = Date.now();
		const id = lease_meta_id(scope);
		return db().open().then(
			(database) =>
				new Promise((resolve, reject) => {
					const tx = database.transaction(["meta"], "readwrite");
					const store = tx.objectStore("meta");
					let rejected = null;
					const get_req = store.get(id);
					get_req.onsuccess = () => {
						const current = get_req.result;
						if (!current || current.owner_id !== lease.owner_id) {
							rejected = new Error("Customers refresh lease lost");
							try {
								tx.abort();
							} catch (e) {}
							return;
						}
						if (cint(current.fencing_token) !== cint(lease.fencing_token)) {
							rejected = new Error("Customers refresh fencing token mismatch");
							try {
								tx.abort();
							} catch (e) {}
							return;
						}
						if (cint(current.expires_at) < now) {
							rejected = new Error("Customers refresh lease expired");
							try {
								tx.abort();
							} catch (e) {}
							return;
						}
						store.put({ ...current, expires_at: now + LEASE_TTL_MS });
					};
					tx.oncomplete = () => (rejected ? reject(rejected) : resolve(true));
					tx.onerror = () => reject(rejected || tx.error || new Error("lease renew failed"));
					tx.onabort = () => reject(rejected || tx.error || new Error("lease renew aborted"));
				})
		);
	}

	function release_lease(scope, lease) {
		if (!lease?.owner_id) return Promise.resolve();
		const id = lease_meta_id(scope);
		return db().open().then(
			(database) =>
				new Promise((resolve, reject) => {
					const tx = database.transaction(["meta"], "readwrite");
					const store = tx.objectStore("meta");
					const get_req = store.get(id);
					get_req.onsuccess = () => {
						const current = get_req.result;
						if (
							current &&
							current.owner_id === lease.owner_id &&
							cint(current.fencing_token) === cint(lease.fencing_token)
						) {
							store.delete(id);
						}
					};
					tx.oncomplete = () => resolve(true);
					tx.onerror = () => reject(tx.error || new Error("lease release failed"));
					tx.onabort = () => reject(tx.error || new Error("lease release aborted"));
				})
		);
	}

	function activate_pointer_with_lease(active_record, download_clear, lease, lease_scope) {
		const now = Date.now();
		const lease_id = lease_meta_id(lease_scope);
		return db().open().then(
			(database) =>
				new Promise((resolve, reject) => {
					const tx = database.transaction(["meta"], "readwrite");
					const store = tx.objectStore("meta");
					let rejected = null;
					const commit_puts = () => {
						store.put(active_record);
						store.put(download_clear);
					};
					tx.oncomplete = () => (rejected ? reject(rejected) : resolve(true));
					tx.onerror = () => reject(rejected || tx.error || new Error("activate tx failed"));
					tx.onabort = () => reject(rejected || tx.error || new Error("activate tx aborted"));
					if (!lease?.owner_id) {
						commit_puts();
					} else {
						const get_req = store.get(lease_id);
						get_req.onsuccess = () => {
							const current = get_req.result;
							if (!current || current.owner_id !== lease.owner_id) {
								rejected = new Error("Customers refresh lease lost");
								try {
									tx.abort();
								} catch (e) {}
								return;
							}
							if (cint(current.fencing_token) !== cint(lease.fencing_token)) {
								rejected = new Error("Customers refresh fencing token mismatch");
								try {
									tx.abort();
								} catch (e) {}
								return;
							}
							if (cint(current.expires_at) < now) {
								rejected = new Error("Customers refresh lease expired");
								try {
									tx.abort();
								} catch (e) {}
								return;
							}
							store.put({ ...current, expires_at: now + LEASE_TTL_MS });
							commit_puts();
						};
					}
				})
		);
	}

	async function activate_snapshot(ctx, stats, lease = null) {
		const customers = (await db().get_all("master_customers")).filter(
			(r) => r.snapshot_id === ctx.snapshot_id && r.scope_key === ctx.scope
		);
		const addresses = (await db().get_all("master_addresses")).filter(
			(r) => r.snapshot_id === ctx.snapshot_id && r.scope_key === ctx.scope
		);
		if (customers.length !== cint(stats.customer_count)) {
			throw new Error(
				`Persisted customer count mismatch (${customers.length} != ${stats.customer_count})`
			);
		}
		if (addresses.length !== cint(stats.address_count)) {
			throw new Error(
				`Persisted address count mismatch (${addresses.length} != ${stats.address_count})`
			);
		}
		const customer_set = new Set(customers.map((c) => c.name));
		for (const addr of addresses) {
			if (addr.customer && !customer_set.has(addr.customer)) {
				throw new Error(`Address ${addr.name} linked to unauthorized customer ${addr.customer}`);
			}
		}

		const previous = await get_active_meta(ctx.scope);
		const activated_at = new Date().toISOString();
		const previous_snapshot_id =
			previous?.active_snapshot_id && previous.active_snapshot_id !== ctx.snapshot_id
				? previous.active_snapshot_id
				: previous?.previous_snapshot_id || null;

		const active_record = {
			id: active_meta_id(ctx.scope),
			type: "customers_active",
			scope_key: ctx.scope,
			site: ctx.site,
			user: ctx.user,
			company: ctx.company,
			pos_profile: ctx.pos_profile,
			group_sig: ctx.group_sig,
			active_snapshot_id: ctx.snapshot_id,
			snapshot_id: ctx.snapshot_id,
			schema_version: SCHEMA_VERSION,
			content_revision: ctx.content_revision,
			eligibility_revision: ctx.eligibility_revision || null,
			status: "complete",
			completion_status: "complete",
			customer_count: stats.customer_count,
			address_count: stats.address_count,
			last_successful_sync_at: activated_at,
			cached_at: activated_at,
			previous_snapshot_id,
		};
		const download_clear = {
			id: download_meta_id(ctx.scope),
			type: "customers_download",
			scope_key: ctx.scope,
			status: "idle",
			completion_status: "idle",
			snapshot_id: null,
			updated_at: activated_at,
		};
		await activate_pointer_with_lease(active_record, download_clear, lease, lease?.scope_key || ctx.scope);
		return {
			snapshot_id: ctx.snapshot_id,
			customer_count: stats.customer_count,
			address_count: stats.address_count,
			status: "complete",
			content_revision: ctx.content_revision,
			previous_snapshot_id,
		};
	}

	async function fetch_manifest({ pos_profile }) {
		const method = "nozom_pos.api.customers.get_customers_manifest";
		const args = { pos_profile };
		const request = window.nozom_pos?.offline?.request;
		if (request?.call) {
			return request.call({ method, args, timeout_ms: 15000, timeout_label: "customers-manifest" });
		}
		return frappe.call({ method, args, freeze: false });
	}

	async function fetch_customers_page({ pos_profile, start, expected_revision }) {
		const method = "nozom_pos.api.customers.get_customers_snapshot_page";
		const args = {
			pos_profile,
			start,
			page_length: PAGE_LENGTH,
			expected_revision,
		};
		const request = window.nozom_pos?.offline?.request;
		if (request?.call) {
			return request.call({ method, args, timeout_ms: 20000, timeout_label: "customers-page" });
		}
		return frappe.call({ method, args, freeze: false });
	}

	async function fetch_addresses_page({ pos_profile, start, expected_revision }) {
		const method = "nozom_pos.api.customers.get_addresses_snapshot_page";
		const args = {
			pos_profile,
			start,
			page_length: PAGE_LENGTH,
			expected_revision,
		};
		const request = window.nozom_pos?.offline?.request;
		if (request?.call) {
			return request.call({ method, args, timeout_ms: 20000, timeout_label: "addresses-page" });
		}
		return frappe.call({ method, args, freeze: false });
	}

	async function download_and_activate(ctx, lease, manifest, on_progress = null) {
		const lease_scope = lease?.scope_key || ctx.scope;
		const report = (partial) => {
			if (typeof on_progress === "function") {
				try {
					on_progress(partial);
				} catch (e) {}
			}
		};

		await db().put("meta", {
			id: download_meta_id(lease_scope),
			type: "customers_download",
			scope_key: lease_scope,
			status: "downloading",
			completion_status: "partial",
			snapshot_id: ctx.snapshot_id,
			updated_at: new Date().toISOString(),
		});

		try {
			let customer_received = 0;
			let address_received = 0;
			const customer_total = cint(manifest.customer_count ?? manifest.total_count);
			const address_total = cint(manifest.address_count);
			ctx.content_revision = manifest.content_revision || manifest.catalog_revision;
			ctx.eligibility_revision = manifest.eligibility_revision || null;

			let start = 0;
			let has_more = true;
			let guard = 0;
			while (has_more && guard < 100000) {
				guard += 1;
				await assert_lease_still_held(lease_scope, lease);
				const r = await fetch_customers_page({
					pos_profile: ctx.pos_profile,
					start,
					expected_revision: ctx.content_revision,
				});
				const page = r.message || r;
				validate_snapshot_page(page, {
					ctx,
					expected_start: start,
					kind: "customers",
				});
				const rows = Array.isArray(page.customers) ? page.customers : page.items || [];
				assert_unique_page_ids(rows, "name", "customer");
				const mapped = rows.map((row) => map_customer(row, ctx));
				if (mapped.length) await db().put_many("master_customers", mapped);
				customer_received += mapped.length;
				report({
					phase: "customers",
					received: customer_received,
					total: customer_total,
					address_received,
					address_total,
				});
				has_more = Boolean(page.has_more);
				if (!has_more) break;
				if (!rows.length) throw new Error("Empty customers page before completion");
				start += rows.length;
			}
			if (customer_received !== customer_total) {
				throw new Error(
					`Incomplete customers download (${customer_received} != ${customer_total})`
				);
			}

			start = 0;
			has_more = true;
			guard = 0;
			while (has_more && guard < 100000) {
				guard += 1;
				await assert_lease_still_held(lease_scope, lease);
				const r = await fetch_addresses_page({
					pos_profile: ctx.pos_profile,
					start,
					expected_revision: ctx.content_revision,
				});
				const page = r.message || r;
				validate_snapshot_page(page, {
					ctx,
					expected_start: start,
					kind: "addresses",
					expected_total: address_total,
				});
				const rows = Array.isArray(page.addresses) ? page.addresses : page.items || [];
				assert_unique_page_ids(
					rows.map((r) => ({ name: `${r.name}::${r.customer}` })),
					"name",
					"address-pair"
				);
				const mapped = rows.map((row) => map_address(row, ctx));
				if (mapped.length) await db().put_many("master_addresses", mapped);
				address_received += mapped.length;
				report({
					phase: "addresses",
					received: customer_received,
					total: customer_total,
					address_received,
					address_total,
				});
				has_more = Boolean(page.has_more);
				if (!has_more) break;
				if (!rows.length) throw new Error("Empty addresses page before completion");
				start += rows.length;
			}
			if (address_received !== address_total) {
				throw new Error(
					`Incomplete addresses download (${address_received} != ${address_total})`
				);
			}

			await assert_lease_still_held(lease_scope, lease);
			ctx.cached_at = new Date().toISOString();
			const activated = await activate_snapshot(
				ctx,
				{ customer_count: customer_received, address_count: address_received },
				lease
			);
			try {
				await cleanup_obsolete_generations(ctx.scope, [
					activated.snapshot_id,
					activated.previous_snapshot_id,
				]);
			} catch (e) {
				console.warn("NOZOM POS customers cleanup failed:", e);
			}
			return activated;
		} catch (e) {
			await clear_generation(ctx.snapshot_id);
			await db().put("meta", {
				id: download_meta_id(lease_scope),
				type: "customers_download",
				scope_key: lease_scope,
				status: "failed",
				completion_status: "partial",
				snapshot_id: ctx.snapshot_id,
				last_error: String(e.message || e),
				last_failed_at: new Date().toISOString(),
			});
			throw e;
		}
	}

	async function with_cross_tab_lock(scope, fn) {
		const owner_id = new_snapshot_id();
		const run = async () => {
			const acquired = await acquire_lease_tx(scope, owner_id);
			if (!acquired?.ok) throw new Error("Customers refresh already in progress");
			try {
				return await fn(acquired.lease);
			} finally {
				await release_lease(scope, acquired.lease);
			}
		};
		const nav = typeof navigator !== "undefined" ? navigator : globalThis.navigator;
		if (nav?.locks?.request) {
			const lock_name = `nozom_pos_customers_${encode_key_part(scope)}`;
			return nav.locks.request(lock_name, { mode: "exclusive", ifAvailable: false }, run);
		}
		return run();
	}

	function refresh_customers(options = {}) {
		const pos_profile = options.pos_profile;
		const company = options.company || "";
		const settings = options.settings || {};
		const on_progress = options.on_progress || null;
		if (!pos_profile) return Promise.reject(new Error("pos_profile is required"));
		if (!nozom_pos.offline.network?.is_online?.()) {
			return Promise.resolve({ skipped: true, reason: "offline" });
		}

		const provisional = resolve_scope_parts({ pos_profile, company, settings });
		const provisional_scope = scope_key(provisional);
		const dedupe_key = options._dedupe_key || provisional_scope;
		if (in_flight.has(dedupe_key)) return in_flight.get(dedupe_key);

		const run = (async () => {
			const manifest_resp = await fetch_manifest({ pos_profile });
			const manifest = manifest_resp.message || manifest_resp;
			if (!manifest?.content_revision && !manifest?.catalog_revision) {
				throw new Error("Invalid customers manifest");
			}
			assert_scope_identity_compatible(provisional, manifest.scope);
			const canonical_scope = scope_key(manifest.scope);
			if (manifest.scope_key && manifest.scope_key !== canonical_scope) {
				throw new Error("Server customers scope_key mismatch");
			}
			// Persist server-confirmed expanded group identity for offline resolves.
			await persist_group_mapping(
				{
					site: manifest.scope.site,
					user: manifest.scope.user,
					company: manifest.scope.company,
					pos_profile: manifest.scope.pos_profile,
				},
				manifest.scope.group_sig || manifest.group_sig
			);
			if (settings && typeof settings === "object") {
				settings.__customer_group_sig = manifest.scope.group_sig || manifest.group_sig;
			}
			return with_cross_tab_lock(canonical_scope, async (lease) => {
				const snapshot_id = new_snapshot_id();
				const ctx = {
					snapshot_id,
					scope: canonical_scope,
					site: manifest.scope.site,
					user: manifest.scope.user,
					company: manifest.scope.company,
					pos_profile: manifest.scope.pos_profile,
					group_sig: manifest.scope.group_sig,
					content_revision: manifest.content_revision || manifest.catalog_revision,
					eligibility_revision: manifest.eligibility_revision || null,
					cached_at: new Date().toISOString(),
				};
				return download_and_activate(ctx, lease, manifest, on_progress);
			});
		})();

		in_flight.set(dedupe_key, run);
		run.finally(() => {
			if (in_flight.get(dedupe_key) === run) in_flight.delete(dedupe_key);
		}).catch(() => {});
		return run;
	}

	async function refresh_from_controller(controller, { on_progress } = {}) {
		const settings = controller?.settings || {};
		return refresh_customers({
			pos_profile: controller.pos_profile,
			company: controller.company || settings.company || controller.frm?.doc?.company,
			settings,
			on_progress,
		});
	}

	async function get_active_generation(scope) {
		const active = await get_active_meta(scope);
		const complete =
			active &&
			(active.status === "complete" || active.completion_status === "complete") &&
			active.active_snapshot_id;
		if (!complete) {
			return { meta: active || null, customers: [], addresses: [], complete: false };
		}
		const snap_id = active.active_snapshot_id;
		const [all_c, all_a] = await Promise.all([
			db().get_all("master_customers"),
			db().get_all("master_addresses"),
		]);
		const customers = all_c.filter((r) => r.scope_key === scope && r.snapshot_id === snap_id);
		const addresses = all_a.filter((r) => r.scope_key === scope && r.snapshot_id === snap_id);
		if (active.customer_count != null && cint(active.customer_count) !== customers.length) {
			return {
				meta: active,
				customers: [],
				addresses: [],
				complete: false,
				reason: "customer_count_mismatch",
			};
		}
		if (active.address_count != null && cint(active.address_count) !== addresses.length) {
			return {
				meta: active,
				customers: [],
				addresses: [],
				complete: false,
				reason: "address_count_mismatch",
			};
		}
		return { meta: active, customers, addresses, complete: true };
	}

	return {
		SCHEMA_VERSION,
		PAGE_LENGTH,
		scope_key,
		encode_key_part,
		resolve_scope_parts,
		resolve_scope_parts_async,
		group_sig_from_settings,
		persist_group_mapping,
		load_persisted_group_sig,
		get_active_meta,
		get_download_meta,
		has_complete_snapshot,
		get_active_generation,
		assert_scope_identity_compatible,
		refresh_customers,
		refresh_from_controller,
		activate_snapshot,
		_fetch_manifest: fetch_manifest,
		_in_flight: in_flight,
		_acquire_lease_tx: acquire_lease_tx,
		_assert_lease_still_held: assert_lease_still_held,
		_release_lease: release_lease,
		_cleanup_obsolete_generations: cleanup_obsolete_generations,
	};
})();

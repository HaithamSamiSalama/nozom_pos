frappe.provide("nozom_pos.offline");

/**
 * Stage 07 — immutable versioned catalog snapshots.
 *
 * Active catalog is selected by an active_snapshot_id pointer per exact scope.
 * Downloads write an independent generation; activation flips the pointer in one
 * meta transaction. Previous complete generations remain readable until cleanup.
 */
nozom_pos.offline.catalog_snapshot = (() => {
	const SCHEMA_VERSION = 2;
	const PAGE_LENGTH = 100;
	const LEASE_TTL_MS = 120000;
	const in_flight = new Map();

	const db = () => nozom_pos.offline.db;
	const helpers = () => nozom_pos.offline.catalog_snapshot_helpers;

	function encode_key_part(value) {
		return encodeURIComponent(String(value ?? "")).replace(/[!'()*]/g, (c) =>
			`%${c.charCodeAt(0).toString(16).toUpperCase()}`
		);
	}

	/**
	 * Collision-safe structured scope serialization (must match Python build_scope_key).
	 * Each field is encodeURIComponent-encoded so raw "::" / "!" inside values cannot collide.
	 */
	function scope_key({ site, user, company, pos_profile, warehouse, price_list }) {
		return [
			"v1",
			encode_key_part(site || ""),
			encode_key_part(user || ""),
			encode_key_part(company || ""),
			encode_key_part(pos_profile || ""),
			encode_key_part(warehouse || ""),
			encode_key_part(price_list || ""),
		].join("!");
	}

	function cstr_safe(value) {
		return value == null ? "" : String(value).trim();
	}

	function assert_scope_identity_compatible(provisional, canonical) {
		const keys = ["site", "user", "company", "pos_profile", "warehouse", "price_list"];
		for (const key of keys) {
			const local = cstr_safe(provisional?.[key]);
			const remote = cstr_safe(canonical?.[key]);
			if (local && remote && local !== remote) {
				throw new Error(`Catalog scope identity mismatch on ${key}`);
			}
		}
	}

	function scope_from_parts(parts) {
		return {
			site: parts.site || "",
			user: parts.user || "",
			company: parts.company || "",
			pos_profile: parts.pos_profile || "",
			warehouse: parts.warehouse || "",
			price_list: parts.price_list || "",
		};
	}

	function active_meta_id(scope) {
		return `catalog_active::${encode_key_part(scope)}`;
	}

	function download_meta_id(scope) {
		return `catalog_download::${encode_key_part(scope)}`;
	}

	function lease_meta_id(scope) {
		return `catalog_lease::${encode_key_part(scope)}`;
	}

	function catalog_item_id(scope, snapshot_id, item_code, uom) {
		return [
			"cat",
			encode_key_part(scope),
			encode_key_part(snapshot_id),
			encode_key_part(item_code),
			encode_key_part(uom || ""),
		].join("!");
	}

	function catalog_group_id(scope, snapshot_id, name) {
		return [
			"catg",
			encode_key_part(scope),
			encode_key_part(snapshot_id),
			encode_key_part(name),
		].join("!");
	}

	function new_snapshot_id() {
		const crypto_obj = (typeof window !== "undefined" && window.crypto) || globalThis.crypto;
		if (crypto_obj?.randomUUID) return crypto_obj.randomUUID();
		return `snap_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
	}

	function new_owner_id() {
		return new_snapshot_id();
	}

	function site_name() {
		const frappe_obj = (typeof window !== "undefined" && window.frappe) || globalThis.frappe;
		const loc = (typeof window !== "undefined" && window.location) || globalThis.location;
		return frappe_obj?.boot?.sitename || loc?.hostname || "";
	}

	async function get_active_meta(scope) {
		return db().get("meta", active_meta_id(scope));
	}

	async function get_download_meta(scope) {
		return db().get("meta", download_meta_id(scope));
	}

	/**
	 * Stage 74 — renew offline pricing policy on an already-complete active
	 * generation without downloading catalog pages. Requires server-issued
	 * policy; never extends validity locally. Does not delete previous gens.
	 */
	async function renew_pricing_policy_on_active(scope, pricing_policy, opts = {}) {
		const active = await get_active_meta(scope);
		if (
			!active ||
			!(active.status === "complete" || active.completion_status === "complete") ||
			!active.active_snapshot_id
		) {
			throw new Error("No complete active catalog for pricing policy renewal");
		}
		if (!pricing_policy || cint(pricing_policy.version) !== 1) {
			throw new Error("Invalid server pricing policy");
		}
		const checked_at = Number(pricing_policy.checked_at);
		const expires_at = Number(pricing_policy.expires_at);
		if (!Number.isFinite(checked_at) || !Number.isFinite(expires_at)) {
			throw new Error("Pricing policy timestamps invalid");
		}
		if (expires_at - checked_at > 86400000) {
			throw new Error("Pricing policy window exceeds 24h safety limit");
		}
		const verified_at = opts.verified_at || new Date().toISOString();
		const updated = {
			...active,
			pricing_policy: {
				version: 1,
				active_selling_rules: cint(pricing_policy.active_selling_rules),
				customer_specific_prices: cint(pricing_policy.customer_specific_prices),
				fixed_price_safe: Boolean(pricing_policy.fixed_price_safe),
				checked_at,
				expires_at,
			},
			last_successful_sync_at: verified_at,
			last_policy_renewed_at: verified_at,
			last_verified_at: verified_at,
		};
		if (opts.catalog_revision) {
			updated.catalog_revision = opts.catalog_revision;
		}
		if (opts.eligibility_revision != null) {
			updated.eligibility_revision = opts.eligibility_revision;
		}
		await db().put("meta", updated);
		return updated;
	}

	/** Back-compat alias used by Stage 05 tests / callers. */
	async function get_snapshot_meta(scope) {
		return get_active_meta(scope);
	}

	function map_catalog_item(item, ctx) {
		const uom = item.uom || item.stock_uom || "";
		return {
			id: catalog_item_id(ctx.scope, ctx.snapshot_id, item.item_code, uom),
			snapshot_id: ctx.snapshot_id,
			scope_key: ctx.scope,
			site: ctx.site,
			user: ctx.user,
			company: ctx.company,
			pos_profile: ctx.pos_profile,
			price_list: ctx.price_list || "",
			warehouse: ctx.warehouse || "",
			catalog_revision: ctx.catalog_revision,
			item_code: item.item_code,
			item_name: item.item_name || item.item_code,
			item_group: item.item_group || "",
			description: item.description || "",
			uom,
			stock_uom: item.stock_uom || uom,
			sales_uom: item.sales_uom || item.stock_uom || uom,
			conversion_factor: item.conversion_factor == null ? null : flt(item.conversion_factor),
			conversion_missing: cint(item.conversion_missing),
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
			ambiguous_barcodes: Array.isArray(item.ambiguous_barcodes) ? item.ambiguous_barcodes : [],
			batch_no: item.batch_no || "",
			serial_no: item.serial_no || "",
			cached_at: ctx.cached_at,
			_snapshot: true,
			_immutable: true,
		};
	}

	function map_catalog_group(g, ctx) {
		return {
			id: catalog_group_id(ctx.scope, ctx.snapshot_id, g.name),
			snapshot_id: ctx.snapshot_id,
			scope_key: ctx.scope,
			site: ctx.site,
			user: ctx.user,
			company: ctx.company,
			pos_profile: ctx.pos_profile,
			price_list: ctx.price_list || "",
			warehouse: ctx.warehouse || "",
			name: g.name,
			parent_item_group: g.parent_item_group || "",
			is_group: cint(g.is_group),
			lft: cint(g.lft),
			rgt: cint(g.rgt),
			cached_at: ctx.cached_at,
			_immutable: true,
		};
	}

	async function write_generation_page(items, groups, ctx) {
		const item_records = (items || [])
			.filter((item) => item && item.item_code)
			.map((item) => map_catalog_item(item, ctx));
		const group_records = (groups || []).map((g) => map_catalog_group(g, ctx));
		if (item_records.length) {
			await db().put_many("catalog_items", item_records);
		}
		if (group_records.length) {
			await db().put_many("catalog_groups", group_records);
		}
		return { item_count: item_records.length, group_count: group_records.length };
	}

	async function clear_generation(snapshot_id) {
		const items = await db().get_all("catalog_items");
		const groups = await db().get_all("catalog_groups");
		for (const row of items) {
			if (row.snapshot_id === snapshot_id) await db().remove("catalog_items", row.id);
		}
		for (const row of groups) {
			if (row.snapshot_id === snapshot_id) await db().remove("catalog_groups", row.id);
		}
		// Also clear any leftover Stage 05 staging rows for this id.
		const staging_items = await db().get_all("catalog_staging_items");
		const staging_groups = await db().get_all("catalog_staging_groups");
		for (const row of staging_items) {
			if (row.snapshot_id === snapshot_id) await db().remove("catalog_staging_items", row.id);
		}
		for (const row of staging_groups) {
			if (row.snapshot_id === snapshot_id) await db().remove("catalog_staging_groups", row.id);
		}
	}

	function validate_generation(rows, groups, stats, ctx) {
		const h = helpers();
		if (rows.length !== stats.item_count) {
			throw new Error(`Persisted item count mismatch (${rows.length} != ${stats.item_count})`);
		}
		if (groups.length !== stats.group_count) {
			throw new Error(`Persisted group count mismatch (${groups.length} != ${stats.group_count})`);
		}
		const identities = new Set();
		let barcode_count = 0;
		for (const row of rows) {
			if (row.scope_key !== ctx.scope) {
				throw new Error("Persisted item scope mismatch");
			}
			if (row.snapshot_id !== ctx.snapshot_id) {
				throw new Error("Persisted item snapshot mismatch");
			}
			const identity = `${row.item_code}\0${row.uom || ""}`;
			if (identities.has(identity)) {
				throw new Error(`Duplicate item identity ${identity}`);
			}
			identities.add(identity);
			barcode_count += Array.isArray(row.barcodes) ? row.barcodes.length : 0;
		}
		if (barcode_count !== stats.barcode_count) {
			throw new Error(`Persisted barcode count mismatch (${barcode_count} != ${stats.barcode_count})`);
		}
		for (const g of groups) {
			if (g.scope_key !== ctx.scope || g.snapshot_id !== ctx.snapshot_id) {
				throw new Error("Persisted group scope/snapshot mismatch");
			}
			if (!g.name) throw new Error("Persisted group missing name");
		}
		if (!h.is_received_count_complete(stats.item_count, stats.total_count, false)) {
			throw new Error("Generation incomplete versus total_count");
		}
		return true;
	}

	/**
	 * Atomic activation: lease ownership (owner+fencing+expiry) + active pointer
	 * + download clear in the SAME meta transaction. Does not delete previous
	 * generation rows.
	 */
	async function activate_snapshot(ctx, stats, lease = null) {
		const rows = (await db().get_all("catalog_items")).filter(
			(r) => r.snapshot_id === ctx.snapshot_id && r.scope_key === ctx.scope
		);
		const groups = (await db().get_all("catalog_groups")).filter(
			(r) => r.snapshot_id === ctx.snapshot_id && r.scope_key === ctx.scope
		);
		validate_generation(rows, groups, stats, ctx);

		const previous = await get_active_meta(ctx.scope);
		const activated_at = new Date().toISOString();
		const previous_snapshot_id =
			previous?.active_snapshot_id && previous.active_snapshot_id !== ctx.snapshot_id
				? previous.active_snapshot_id
				: previous?.previous_snapshot_id || null;
		const active_record = {
			id: active_meta_id(ctx.scope),
			type: "catalog_active",
			scope_key: ctx.scope,
			site: ctx.site,
			user: ctx.user,
			company: ctx.company,
			pos_profile: ctx.pos_profile,
			warehouse: ctx.warehouse,
			price_list: ctx.price_list,
			active_snapshot_id: ctx.snapshot_id,
			snapshot_id: ctx.snapshot_id,
			schema_version: SCHEMA_VERSION,
			catalog_revision: ctx.catalog_revision,
			status: "complete",
			completion_status: "complete",
			item_count: stats.item_count,
			group_count: stats.group_count,
			barcode_count: stats.barcode_count,
			total_count: stats.total_count,
			hide_unavailable_items: ctx.hide_unavailable_items,
			item_group_mode: ctx.item_group_mode,
			eligibility_revision: ctx.eligibility_revision || null,
			pricing_policy: ctx.pricing_policy || null,
			last_successful_sync_at: activated_at,
			cached_at: activated_at,
			previous_snapshot_id,
		};
		const download_clear = {
			id: download_meta_id(ctx.scope),
			type: "catalog_download",
			scope_key: ctx.scope,
			status: "idle",
			completion_status: "idle",
			snapshot_id: null,
			updated_at: activated_at,
		};

		const lease_scope = lease?.scope_key || ctx.scope;
		await activate_pointer_with_lease(active_record, download_clear, lease, lease_scope);

		return {
			snapshot_id: ctx.snapshot_id,
			item_count: stats.item_count,
			group_count: stats.group_count,
			barcode_count: stats.barcode_count,
			status: "complete",
			catalog_revision: ctx.catalog_revision,
			previous_snapshot_id,
		};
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

					tx.oncomplete = () => {
						if (rejected) reject(rejected);
						else resolve(true);
					};
					tx.onerror = () => reject(rejected || tx.error || new Error("activate tx failed"));
					tx.onabort = () =>
						reject(rejected || tx.error || new Error("activate tx aborted"));

					if (!lease?.owner_id) {
						commit_puts();
					} else {
						const get_req = store.get(lease_id);
						get_req.onsuccess = () => {
							const current = get_req.result;
							if (!current || current.owner_id !== lease.owner_id) {
								rejected = new Error("Catalog refresh lease lost (stolen or expired)");
								try {
									tx.abort();
								} catch (e) {
									/* ignore */
								}
								return;
							}
							if (cint(current.fencing_token) !== cint(lease.fencing_token)) {
								rejected = new Error("Catalog refresh fencing token mismatch");
								try {
									tx.abort();
								} catch (e) {
									/* ignore */
								}
								return;
							}
							if (cint(current.expires_at) < now) {
								rejected = new Error("Catalog refresh lease expired");
								try {
									tx.abort();
								} catch (e) {
									/* ignore */
								}
								return;
							}
							store.put({
								...current,
								expires_at: now + LEASE_TTL_MS,
							});
							commit_puts();
						};
					}
				})
		);
	}

	async function cleanup_obsolete_generations(scope, keep_ids) {
		const keep = new Set((keep_ids || []).filter(Boolean));
		// Re-check active pointer so we never delete the live generation.
		const active = await get_active_meta(scope);
		if (active?.active_snapshot_id) keep.add(active.active_snapshot_id);
		if (active?.previous_snapshot_id) keep.add(active.previous_snapshot_id);

		// Protect newer in-progress download generations from concurrent cleanup.
		const download = await get_download_meta(scope);
		if (
			download?.snapshot_id &&
			(download.status === "downloading" || download.completion_status === "partial")
		) {
			keep.add(download.snapshot_id);
		}

		const items = await db().get_all("catalog_items");
		const groups = await db().get_all("catalog_groups");
		const item_ids = items
			.filter((row) => row.scope_key === scope && !keep.has(row.snapshot_id))
			.map((row) => row.id);
		const group_ids = groups
			.filter((row) => row.scope_key === scope && !keep.has(row.snapshot_id))
			.map((row) => row.id);

		if (!item_ids.length && !group_ids.length) return;

		await db().with_stores(["catalog_items", "catalog_groups"], "readwrite", (stores) => {
			item_ids.forEach((id) => stores.catalog_items.delete(id));
			group_ids.forEach((id) => stores.catalog_groups.delete(id));
		});
	}

	async function fetch_manifest({ pos_profile, price_list }) {
		const request = window.nozom_pos?.offline?.request;
		const args = { pos_profile, price_list };
		const method = "nozom_pos.api.catalog.get_catalog_manifest";
		if (request?.call) {
			return request.call({
				method,
				args,
				timeout_ms: 15000,
				timeout_label: "catalog-manifest",
			});
		}
		return frappe.call({ method, args, freeze: false });
	}

	async function fetch_page({ pos_profile, price_list, start, include_groups, expected_revision }) {
		const request = window.nozom_pos?.offline?.request;
		const args = {
			pos_profile,
			price_list,
			start,
			page_length: PAGE_LENGTH,
			include_groups: include_groups ? 1 : 0,
			expected_revision,
		};
		const method = "nozom_pos.api.catalog.get_catalog_snapshot_page";
		if (request?.call) {
			return request.call({
				method,
				args,
				timeout_ms: 20000,
				timeout_label: "catalog-snapshot",
			});
		}
		return frappe.call({ method, args, freeze: false });
	}

	function assert_page_shape(page, expected) {
		if (!page || typeof page !== "object") throw new Error("Invalid catalog page payload");
		if (!page.scope || typeof page.scope !== "object") throw new Error("Missing page scope");
		if (!page.catalog_revision) throw new Error("Missing catalog_revision");
		if (cint(page.schema_version) < 2) throw new Error("Unsupported catalog schema_version");
		if (!Array.isArray(page.items)) throw new Error("Missing items array");
		if (page.start == null || page.page_length == null || page.total_count == null) {
			throw new Error("Missing pagination metadata");
		}
		if (!helpers().scopes_match(expected.scope, page.scope)) {
			throw new Error("Scope mismatch between server pages");
		}
		if (cstr_safe(page.catalog_revision) !== cstr_safe(expected.revision)) {
			throw new Error("Catalog revision mismatch across pages");
		}
		if (cint(page.start) !== cint(expected.start)) {
			throw new Error("Page offset mismatch");
		}
	}

	async function download_and_activate(ctx, lease, manifest = null, on_progress = null) {
		// Lease is held on the canonical server scope key (validated before acquire).
		const lease_scope = lease?.scope_key || ctx.scope;
		const started_at = new Date().toISOString();
		const report_progress = (partial) => {
			if (typeof on_progress === "function") {
				try {
					on_progress(partial);
				} catch (e) {
					/* ignore progress UI errors */
				}
			}
		};

		// Download status is SEPARATE from active metadata — never overwrite active.
		await db().put("meta", {
			id: download_meta_id(lease_scope),
			type: "catalog_download",
			scope_key: lease_scope,
			status: "downloading",
			completion_status: "partial",
			snapshot_id: ctx.snapshot_id,
			started_at,
			owner_id: lease?.owner_id || null,
			fencing_token: lease?.fencing_token || null,
		});

		let start = 0;
		let received = 0;
		let barcode_count = 0;
		let group_count = 0;
		let total_count = null;
		let has_more = true;
		let guard = 0;
		const seen_identities = new Set();
		let previous_active = null;

		try {
			if (!manifest) {
				const manifest_resp = await fetch_manifest({
					pos_profile: ctx.pos_profile,
					price_list: ctx.price_list,
				});
				manifest = manifest_resp.message || manifest_resp;
			}
			if (!manifest?.catalog_revision || !manifest.scope) {
				throw new Error("Invalid catalog manifest");
			}
			assert_scope_identity_compatible(ctx.expected_scope || ctx, manifest.scope);
			const canonical_scope = scope_key(manifest.scope);
			const manifest_scope_key = manifest.scope_key || canonical_scope;
			if (manifest_scope_key !== canonical_scope) {
				throw new Error("Server scope_key does not match canonical serialization");
			}
			if (lease_scope && lease_scope !== canonical_scope) {
				throw new Error("Lease scope does not match canonical server scope");
			}
			// Server-confirmed canonical scope becomes the identity for stored generations.
			ctx.site = manifest.scope.site;
			ctx.user = manifest.scope.user;
			ctx.company = manifest.scope.company;
			ctx.pos_profile = manifest.scope.pos_profile;
			ctx.warehouse = manifest.scope.warehouse;
			ctx.price_list = manifest.scope.price_list;
			ctx.scope = canonical_scope;
			ctx.catalog_revision = manifest.catalog_revision;
			ctx.hide_unavailable_items = cint(manifest.hide_unavailable_items);
			ctx.item_group_mode = manifest.item_group_mode;
			ctx.eligibility_revision = manifest.eligibility_revision || null;
			ctx.pricing_policy = manifest.pricing_policy || null;
			ctx.expected_scope = scope_from_parts(manifest.scope);
			total_count = cint(manifest.total_count);
			if (manifest.group_count != null && cint(manifest.group_count) < 0) {
				throw new Error("Invalid manifest group_count");
			}
			previous_active = await get_active_meta(ctx.scope);
			report_progress({
				phase: "download",
				received: 0,
				total: total_count,
				percent: total_count ? 0 : 100,
			});

			while (has_more && guard < 100000) {
				guard += 1;
				await assert_lease_still_held(lease_scope, lease);

				const r = await fetch_page({
					pos_profile: ctx.pos_profile,
					price_list: ctx.price_list,
					start,
					include_groups: start === 0,
					expected_revision: ctx.catalog_revision,
				});
				const page = r.message || r;
				assert_page_shape(page, {
					scope: ctx.expected_scope,
					revision: ctx.catalog_revision,
					start,
				});

				if (cint(page.total_count) !== total_count) {
					throw new Error("Catalog total_count changed during download");
				}

				let page_groups = [];
				if (start === 0) {
					page_groups = Array.isArray(page.item_groups) ? page.item_groups : [];
					group_count = page_groups.length;
					if (page.group_count != null && cint(page.group_count) !== group_count) {
						throw new Error("group_count metadata mismatch");
					}
				}

				const page_items = page.items;
				for (const item of page_items) {
					const identity = `${item.item_code}\0${item.uom || item.stock_uom || ""}`;
					if (seen_identities.has(identity)) {
						throw new Error(`Duplicate item across pages: ${identity}`);
					}
					seen_identities.add(identity);
				}

				const written = await write_generation_page(page_items, page_groups, ctx);
				if (written.item_count !== page_items.length) {
					throw new Error("Failed to persist all page items");
				}
				received += page_items.length;
				barcode_count += cint(page.barcode_count_page);
				report_progress({
					phase: "download",
					received,
					total: total_count,
					percent: total_count
						? Math.min(100, Math.round((received / total_count) * 100))
						: 100,
				});

				has_more = Boolean(page.has_more);
				if (!has_more) break;
				if (page_items.length === 0) throw new Error("Empty catalog page before completion");
				if (page_items.length < cint(page.page_length || PAGE_LENGTH) && has_more) {
					throw new Error("Short catalog page reported has_more");
				}
				start += page_items.length;
			}

			if (!helpers().is_received_count_complete(received, total_count ?? -1, has_more)) {
				throw new Error(
					`Incomplete catalog download (received=${received}, total=${total_count}, has_more=${has_more})`
				);
			}

			await assert_lease_still_held(lease_scope, lease);
			ctx.cached_at = new Date().toISOString();

			const activated = await activate_snapshot(
				ctx,
				{
					item_count: received,
					group_count,
					barcode_count,
					total_count: total_count || 0,
				},
				lease
			);

			// Cleanup is best-effort AFTER successful activation — failure must not
			// roll back or mark the new catalog failed.
			try {
				await cleanup_obsolete_generations(ctx.scope, [
					activated.snapshot_id,
					activated.previous_snapshot_id,
				]);
			} catch (cleanup_err) {
				console.warn("NOZOM POS catalog cleanup failed after activation:", cleanup_err);
			}

			return activated;
		} catch (e) {
			await clear_generation(ctx.snapshot_id);
			await db().put("meta", {
				id: download_meta_id(lease_scope),
				type: "catalog_download",
				scope_key: lease_scope,
				status: "failed",
				completion_status: "partial",
				snapshot_id: ctx.snapshot_id,
				last_error: String(e.message || e),
				last_failed_at: new Date().toISOString(),
			});
			// Active pointer untouched — verify for callers/tests.
			if (ctx.scope) {
				const still_active = await get_active_meta(ctx.scope);
				if (
					previous_active?.active_snapshot_id &&
					still_active?.active_snapshot_id !== previous_active.active_snapshot_id
				) {
					console.error(
						"NOZOM POS invariant violated: active snapshot changed on failed refresh"
					);
				}
			}
			throw e;
		}
	}

	/**
	 * Transactional lease acquisition with fencing token.
	 * Uses request chaining inside one IDB transaction (no await gaps).
	 */
	function acquire_lease_tx(scope, owner_id) {
		const now = Date.now();
		const id = lease_meta_id(scope);
		return db().open().then(
			(database) =>
				new Promise((resolve, reject) => {
					const tx = database.transaction(["meta"], "readwrite");
					const store = tx.objectStore("meta");
					const get_req = store.get(id);
					let outcome = null;
					get_req.onsuccess = () => {
						const existing = get_req.result;
						if (
							existing &&
							existing.owner_id &&
							existing.owner_id !== owner_id &&
							cint(existing.expires_at) > now
						) {
							outcome = { ok: false, reason: "held", existing };
							return;
						}
						const fencing_token = cint(existing?.fencing_token) + 1;
						const lease = {
							id,
							type: "catalog_lease",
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
							rejected = new Error("Catalog refresh lease lost (stolen or expired)");
							try {
								tx.abort();
							} catch (e) {
								/* ignore */
							}
							return;
						}
						if (cint(current.fencing_token) !== cint(lease.fencing_token)) {
							rejected = new Error("Catalog refresh fencing token mismatch");
							try {
								tx.abort();
							} catch (e) {
								/* ignore */
							}
							return;
						}
						if (cint(current.expires_at) < now) {
							rejected = new Error("Catalog refresh lease expired");
							try {
								tx.abort();
							} catch (e) {
								/* ignore */
							}
							return;
						}
						store.put({
							...current,
							expires_at: now + LEASE_TTL_MS,
						});
					};
					tx.oncomplete = () => {
						if (rejected) reject(rejected);
						else resolve(true);
					};
					tx.onerror = () => reject(rejected || tx.error || new Error("lease renew failed"));
					tx.onabort = () =>
						reject(rejected || tx.error || new Error("lease renew aborted"));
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

	async function with_cross_tab_lock(scope, fn) {
		const owner_id = new_owner_id();
		const lock_name = `nozom_pos_catalog_${encode_key_part(scope)}`;
		const nav = typeof navigator !== "undefined" ? navigator : globalThis.navigator;

		const run_with_lease = async () => {
			const acquired = await acquire_lease_tx(scope, owner_id);
			if (!acquired?.ok) {
				throw new Error("Catalog refresh already in progress in another tab");
			}
			try {
				return await fn(acquired.lease);
			} finally {
				await release_lease(scope, acquired.lease);
			}
		};

		if (nav?.locks?.request) {
			return nav.locks.request(lock_name, { mode: "exclusive", ifAvailable: false }, async () =>
				run_with_lease()
			);
		}
		return run_with_lease();
	}

	function refresh_catalog(options = {}) {
		const pos_profile = options.pos_profile;
		const price_list = options.price_list || "";
		const company = options.company || "";
		const warehouse = options.warehouse || "";
		const user = options.user || frappe.session?.user || "";
		const site = options.site || site_name();
		const on_progress = options.on_progress || null;

		if (!pos_profile) {
			return Promise.reject(new Error("pos_profile is required for catalog refresh"));
		}
		if (!nozom_pos.offline.network?.is_online?.()) {
			return Promise.resolve({ skipped: true, reason: "offline" });
		}

		const provisional = {
			site,
			user,
			company,
			pos_profile,
			warehouse,
			price_list,
		};
		const provisional_scope = scope_key(provisional);
		const dedupe_key = options._dedupe_key || provisional_scope;

		if (in_flight.has(dedupe_key)) {
			return in_flight.get(dedupe_key);
		}

		const run = (async () => {
			// Validate canonical server scope BEFORE acquiring the lease.
			const manifest_resp = await fetch_manifest({ pos_profile, price_list });
			const manifest = manifest_resp.message || manifest_resp;
			if (!manifest?.catalog_revision || !manifest.scope) {
				throw new Error("Invalid catalog manifest");
			}
			assert_scope_identity_compatible(provisional, manifest.scope);
			const canonical_scope = scope_key(manifest.scope);
			if (manifest.scope_key && manifest.scope_key !== canonical_scope) {
				throw new Error("Server scope_key does not match canonical serialization");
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
					warehouse: manifest.scope.warehouse,
					price_list: manifest.scope.price_list,
					hide_unavailable_items: cint(manifest.hide_unavailable_items),
					item_group_mode: manifest.item_group_mode,
					catalog_revision: manifest.catalog_revision,
					eligibility_revision: manifest.eligibility_revision || null,
					expected_scope: scope_from_parts(manifest.scope),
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

	async function refresh_catalog_from_controller(controller, { on_progress } = {}) {
		const settings = controller?.settings || {};
		return refresh_catalog({
			pos_profile: controller.pos_profile,
			company: controller.company || settings.company || controller.frm?.doc?.company,
			price_list:
				settings.selling_price_list || controller.frm?.doc?.selling_price_list || "",
			warehouse: settings.warehouse || controller.frm?.doc?.set_warehouse || "",
			user: frappe.session?.user,
			site: site_name(),
			settings,
			on_progress,
		});
	}

	/**
	 * Consistent generation read inside one readonly transaction when possible.
	 * Validates persisted counts before declaring readiness.
	 */
	async function get_active_generation(scope) {
		const database = await db().open();
		if (database?.transaction) {
			try {
				const result = await new Promise((resolve, reject) => {
					const tx = database.transaction(
						["meta", "catalog_items", "catalog_groups"],
						"readonly"
					);
					const meta_store = tx.objectStore("meta");
					const items_store = tx.objectStore("catalog_items");
					const groups_store = tx.objectStore("catalog_groups");
					let meta = null;
					let items = [];
					let groups = [];
					const meta_req = meta_store.get(active_meta_id(scope));
					meta_req.onsuccess = () => {
						meta = meta_req.result || null;
						const items_req = items_store.getAll
							? items_store.getAll()
							: null;
						const finish_items = (all_items) => {
							const snap_id = meta?.active_snapshot_id;
							items = (all_items || []).filter(
								(r) => r.scope_key === scope && r.snapshot_id === snap_id
							);
							const groups_req = groups_store.getAll
								? groups_store.getAll()
								: null;
							if (!groups_req) {
								resolve({ meta, items, groups: [], used_fallback: true });
								return;
							}
							groups_req.onsuccess = () => {
								groups = (groups_req.result || []).filter(
									(r) => r.scope_key === scope && r.snapshot_id === snap_id
								);
							};
						};
						if (!items_req) {
							resolve({ meta, items: [], groups: [], used_fallback: true });
							return;
						}
						items_req.onsuccess = () => finish_items(items_req.result || []);
					};
					tx.oncomplete = () =>
						resolve({
							meta,
							items,
							groups,
							used_fallback: false,
						});
					tx.onerror = () => reject(tx.error || new Error("generation read failed"));
					tx.onabort = () => reject(tx.error || new Error("generation read aborted"));
				});
				if (!result.used_fallback) {
					return finalize_generation_read(scope, result.meta, result.items, result.groups);
				}
			} catch (e) {
				/* fall through to get_all path for harness mocks without getAll */
			}
		}

		const active = await get_active_meta(scope);
		const complete =
			active &&
			(active.status === "complete" || active.completion_status === "complete") &&
			active.active_snapshot_id;
		if (!complete) {
			return { meta: active || null, items: [], groups: [], complete: false };
		}
		const snap_id = active.active_snapshot_id;
		const [all_items, all_groups] = await Promise.all([
			db().get_all("catalog_items"),
			db().get_all("catalog_groups"),
		]);
		return finalize_generation_read(
			scope,
			active,
			all_items.filter((r) => r.scope_key === scope && r.snapshot_id === snap_id),
			all_groups.filter((r) => r.scope_key === scope && r.snapshot_id === snap_id)
		);
	}

	function finalize_generation_read(scope, active, items, groups) {
		const complete =
			active &&
			(active.status === "complete" || active.completion_status === "complete") &&
			active.active_snapshot_id;
		if (!complete) {
			return { meta: active || null, items: [], groups: [], complete: false };
		}
		if (active.item_count != null && cint(active.item_count) !== items.length) {
			return {
				meta: active,
				items: [],
				groups: [],
				complete: false,
				reason: "item_count_mismatch",
			};
		}
		if (active.group_count != null && cint(active.group_count) !== groups.length) {
			return {
				meta: active,
				items: [],
				groups: [],
				complete: false,
				reason: "group_count_mismatch",
			};
		}
		return { meta: active, items, groups, complete: true };
	}

	async function get_active_items(scope) {
		const generation = await get_active_generation(scope);
		return generation.items;
	}

	async function get_active_groups(scope) {
		const generation = await get_active_generation(scope);
		return generation.groups;
	}

	async function has_complete_snapshot(scope) {
		const active = await get_active_meta(scope);
		return Boolean(
			active &&
				(active.status === "complete" || active.completion_status === "complete") &&
				active.active_snapshot_id
		);
	}

	return {
		SCHEMA_VERSION,
		PAGE_LENGTH,
		scope_key,
		encode_key_part,
		catalog_item_id,
		catalog_group_id,
		get_snapshot_meta,
		get_active_meta,
		get_download_meta,
		get_active_items,
		get_active_groups,
		get_active_generation,
		has_complete_snapshot,
		assert_scope_identity_compatible,
		refresh_catalog,
		refresh_catalog_from_controller,
		activate_snapshot,
		renew_pricing_policy_on_active,
		_in_flight: in_flight,
		_clear_generation: clear_generation,
		_clear_staging: clear_generation,
		_activate_snapshot: activate_snapshot,
		_map_staging_item: map_catalog_item,
		_to_live_item: (row) => row,
		_acquire_lease_tx: acquire_lease_tx,
		_assert_lease_still_held: assert_lease_still_held,
		_release_lease: release_lease,
		_cleanup_obsolete_generations: cleanup_obsolete_generations,
		_fetch_manifest: fetch_manifest,
	};
})();

nozom_pos.offline.catalog_snapshot_helpers = {
	is_received_count_complete(received_count, total_count, has_more) {
		if (has_more) return false;
		return cint(received_count) === cint(total_count);
	},
	page_has_more(total_count, start, page_length, page_item_count) {
		if (cint(total_count) <= 0) return false;
		if (cint(page_item_count) <= 0) return false;
		return start + page_item_count < total_count;
	},
	clamp_page_length(page_length, max = 200, fallback = 100) {
		let value = cint(page_length);
		if (value <= 0) value = fallback;
		return Math.min(value, max);
	},
	scopes_match(a = {}, b = {}) {
		const keys = ["site", "user", "company", "pos_profile", "warehouse", "price_list"];
		return keys.every((k) => String(a[k] || "") === String(b[k] || ""));
	},
	encode_key_part(value) {
		return encodeURIComponent(String(value ?? "")).replace(/[!'()*]/g, (c) =>
			`%${c.charCodeAt(0).toString(16).toUpperCase()}`
		);
	},
};

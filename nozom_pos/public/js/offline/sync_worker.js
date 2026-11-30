frappe.provide("nozom_pos.offline");

/**
 * Background flush of queued offline sales.
 * Retries only when there is pending work, with conservative backoff.
 * No heartbeat / connectivity polling.
 */
nozom_pos.offline.sync_worker = (() => {
	let running = false;
	let timer = null;
	let controller_ctx = null;
	let current_delay_ms = 5000;
	let net_bound = false;
	const TAB_ID =
		(typeof crypto !== "undefined" && crypto.randomUUID && crypto.randomUUID()) ||
		`tab-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	const LEASE_ID = "sync_worker_lease";
	const LEASE_TTL_MS = 30000;

	const DELAYS_MS = [5000, 10000, 20000, 30000, 45000, 60000];

	async function acquire_web_lock() {
		if (!navigator?.locks?.request) return null;
		return new Promise((resolve) => {
			let releaseResolve = null;
			const held = new Promise((r) => {
				releaseResolve = r;
			});
			navigator.locks
				.request(
					"nozom_pos_sync_worker",
					{ ifAvailable: true },
					async (lock) => {
						if (!lock) {
							resolve({ ok: false, release: async () => {} });
							return;
						}
						resolve({
							ok: true,
							kind: "web_lock",
							release: async () => {
								if (releaseResolve) {
									releaseResolve();
									releaseResolve = null;
								}
							},
						});
						// Resolve directly on release — no 200ms polling.
						await held;
					}
				)
				.catch(() => resolve({ ok: false, release: async () => {} }));
		});
	}

	async function acquire_idb_lease() {
		const now = Date.now();
		const token = `${TAB_ID}:${now}:${Math.random().toString(16).slice(2)}`;
		const expires_at = new Date(now + LEASE_TTL_MS).toISOString();
		const result = await nozom_pos.offline.db.atomic_update("meta", LEASE_ID, (existing) => {
			if (
				existing?.owner &&
				existing.owner !== TAB_ID &&
				existing.expires_at &&
				Date.parse(existing.expires_at) > now
			) {
				return { __abort: true, reason: "idb_lease_held" };
			}
			return {
				id: LEASE_ID,
				owner: TAB_ID,
				token,
				expires_at,
				updated_at: new Date().toISOString(),
			};
		});
		if (result?.__abort) {
			return { ok: false, reason: result.reason || "idb_lease_held" };
		}
		const record = result?.record;
		if (!record || record.owner !== TAB_ID || record.token !== token) {
			return { ok: false, reason: "idb_lease_lost" };
		}
		return {
			ok: true,
			kind: "idb",
			token,
			release: async () => {
				await nozom_pos.offline.db.atomic_update("meta", LEASE_ID, (cur) => {
					if (!cur || cur.token !== token || cur.owner !== TAB_ID) {
						return { __abort: true, reason: "not_owner" };
					}
					return null; // delete
				});
			},
		};
	}

	async function acquire_lease() {
		// Prefer Web Locks; fall back to atomic IndexedDB lease. Never fail open.
		try {
			const web = await acquire_web_lock();
			if (web?.ok) {
				return { ok: true, release: web.release, kind: "web_lock" };
			}
			if (web && !web.ok && navigator?.locks?.request) {
				return { ok: false, reason: "web_lock_held" };
			}
		} catch (e) {
			/* fall through to IDB */
		}

		try {
			return await acquire_idb_lease();
		} catch (e) {
			// Fail closed — never sync without a durable lease.
			return { ok: false, reason: "lease_storage_failed", error: String(e.message || e) };
		}
	}

	async function renew_lease(lease) {
		if (!lease?.ok || lease.kind === "web_lock") return true;
		try {
			const result = await nozom_pos.offline.db.atomic_update("meta", LEASE_ID, (existing) => {
				if (!existing || existing.owner !== TAB_ID || existing.token !== lease.token) {
					return { __abort: true, reason: "ownership_lost" };
				}
				return {
					id: LEASE_ID,
					owner: TAB_ID,
					token: lease.token,
					expires_at: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
					updated_at: new Date().toISOString(),
				};
			});
			if (result?.__abort) return false;
			return Boolean(result?.record && result.record.token === lease.token);
		} catch (e) {
			return false;
		}
	}

	async function release_lease(lease) {
		if (lease?.release) {
			try {
				await lease.release();
			} catch (e) {
				/* ignore */
			}
			return;
		}
		try {
			await nozom_pos.offline.db.atomic_update("meta", LEASE_ID, (existing) => {
				if (existing?.owner === TAB_ID) return null;
				return { __abort: true, reason: "not_owner" };
			});
		} catch (e) {
			/* ignore */
		}
	}

	function authorized_controller_scope() {
		const ctx = controller_ctx || {};
		const controller = window.cur_pos;
		const user = cstr(ctx.user || frappe.session?.user || "").trim();
		const company = cstr(ctx.company || controller?.company || "").trim();
		const pos_profile = cstr(ctx.pos_profile || controller?.pos_profile || "").trim();
		const site = cstr(
			ctx.site || frappe.boot?.sitename || window.location?.hostname || ""
		).trim();
		if (!user || user === "Guest" || !company || !pos_profile || !site) {
			return null;
		}
		return { user, company, pos_profile, site };
	}

	function set_ctx(ctx) {
		controller_ctx = ctx || null;
	}

	function next_delay(from_ms) {
		const cur = cint(from_ms) || DELAYS_MS[0];
		const idx = DELAYS_MS.findIndex((d) => d >= cur);
		if (idx < 0) return DELAYS_MS[DELAYS_MS.length - 1];
		return DELAYS_MS[Math.min(idx + 1, DELAYS_MS.length - 1)];
	}

	async function has_pending(scope = null) {
		try {
			const auth = scope || authorized_controller_scope();
			if (!auth) {
				// Without authorized scope we cannot safely claim pending work.
				return false;
			}
			const counts = await nozom_pos.offline.tx_queue.counts(auth);
			const cust = await nozom_pos.offline.customer_store?.list_ready?.(5);
			const addrs = await nozom_pos.offline.address_store?.list_ready?.(5);
			const drafts = await nozom_pos.offline.draft_store?.list_ready?.(5, auth);
			let unresolved = 0;
			try {
				unresolved = cint(
					await nozom_pos.offline.checkout_identity?.count_unresolved?.(auth)
				);
			} catch (e) {
				unresolved = 0;
			}
			return (
				cint(counts.queued) + cint(counts.syncing) + cint(counts.failed) > 0 ||
				Boolean(cust?.length) ||
				Boolean(addrs?.length) ||
				Boolean(drafts?.length) ||
				unresolved > 0
			);
		} catch (e) {
			return false;
		}
	}

	async function flush_drafts({ limit = 20 } = {}) {
		const store = nozom_pos.offline.draft_store;
		if (!store?.list_ready) return { synced: 0, failed: 0, conflicts: 0 };

		const batch = await store.list_ready(limit);
		if (!batch.length) return { synced: 0, failed: 0, conflicts: 0 };

		// Resolve local customers on drafts before sync
		const resolved = [];
		for (const draft of batch) {
			try {
				if (draft.customer && nozom_pos.offline.customer_store?.is_local_id?.(draft.customer)) {
					const mapped = await nozom_pos.offline.customer_store.resolve_server_name(
						draft.pos_profile,
						draft.customer
					);
					if (!mapped) {
						await store.update(draft.id, {
							last_error: __("Customer must sync before the draft."),
						});
						continue;
					}
					await store.update(draft.id, {
						customer: mapped,
						local_customer_id: draft.customer,
					});
					resolved.push({ ...draft, customer: mapped, local_customer_id: draft.customer });
				} else {
					resolved.push(draft);
				}
			} catch (e) {
				await store.mark_failed(draft.id, e.message);
			}
		}

		if (!resolved.length) return { synced: 0, failed: 0, conflicts: 0 };

		const request = nozom_pos.offline.request;
		let response = null;
		try {
			const r = request
				? await request.call({
						method: "nozom_pos.api.offline.sync_drafts",
						args: { payloads: resolved },
						timeout_ms: 12000,
						timeout_label: "draft_sync",
				  })
				: await new Promise((resolve, reject) => {
						frappe.call({
							method: "nozom_pos.api.offline.sync_drafts",
							args: { payloads: resolved },
							freeze: false,
							callback: (res) => resolve(res),
							error: (err) => reject(err),
						});
				  });
			response = r.message || { results: [] };
			nozom_pos.offline.network.mark_reachable({ reason: "draft_sync_ok" });
		} catch (err) {
			nozom_pos.offline.network.mark_unreachable({ reason: "draft_sync_transport" });
			for (const row of resolved) {
				await store.mark_failed(row.id, err?.message || __("Network error while syncing drafts"));
			}
			return { synced: 0, failed: resolved.length, conflicts: 0 };
		}

		const results = response.results || [];
		let synced = 0;
		let failed = 0;
		let conflicts = 0;

		for (let i = 0; i < resolved.length; i++) {
			const row = resolved[i];
			const result =
				results.find((r) => r.local_uuid === row.id || r.local_uuid === row.local_uuid) ||
				results.find((r) => r.idempotency_key === row.idempotency_key) ||
				results[i] || { status: "FAILED", message: __("Missing draft sync result") };

			if (result.status === "SYNCED" && result.name) {
				await store.mark_synced(row.id, result.doctype, result.name);
				synced += 1;
			} else if (result.status === "CONFLICT") {
				await store.mark_failed(row.id, result.message || result.error_code, true);
				conflicts += 1;
			} else {
				await store.mark_failed(row.id, result.message || result.error_code || __("Draft sync failed"));
				failed += 1;
			}
		}

		return { synced, failed, conflicts };
	}

	async function flush_customers({ limit = 20 } = {}) {
		const store = nozom_pos.offline.customer_store;
		if (!store?.list_ready) return { synced: 0, failed: 0, conflicts: 0 };

		const batch = await store.list_ready(limit);
		if (!batch.length) return { synced: 0, failed: 0, conflicts: 0 };

		// Stage 35 — scrub invalid optional phones before sync (preserve identities).
		const prepared = [];
		for (const row of batch) {
			let working = row;
			const phone = cstr(row?.payload?.mobile_no || "").trim();
			if (phone && store.is_valid_phone && !store.is_valid_phone(phone)) {
				const scrub = await store.scrub_phone_and_requeue?.(row);
				if (scrub?.scrubbed) {
					console.info("NOZOM POS STAGE 35: Invalid phone removed", scrub.previous);
					working = {
						...row,
						payload: { ...(row.payload || {}), mobile_no: "" },
						status: "QUEUED",
						last_error: null,
						error_code: null,
						permanent: false,
					};
				}
			}
			prepared.push(working);
		}

		const request = nozom_pos.offline.request;
		let response = null;
		try {
			const r = request
				? await request.call({
						method: "nozom_pos.api.offline.sync_customers",
						args: { payloads: prepared },
						timeout_ms: 12000,
						timeout_label: "customer_sync",
				  })
				: await new Promise((resolve, reject) => {
						frappe.call({
							method: "nozom_pos.api.offline.sync_customers",
							args: { payloads: prepared },
							freeze: false,
							callback: (res) => resolve(res),
							error: (err) => reject(err),
						});
				  });
			response = r.message || { results: [] };
			nozom_pos.offline.network.mark_reachable({ reason: "customer_sync_ok" });
		} catch (err) {
			nozom_pos.offline.network.mark_unreachable({ reason: "customer_sync_transport" });
			for (const row of prepared) {
				await store.mark_failed(row, err?.message || __("Network error while syncing customers"));
			}
			return { synced: 0, failed: prepared.length, conflicts: 0 };
		}

		const results = response.results || [];
		let synced = 0;
		let failed = 0;
		let conflicts = 0;

		for (let i = 0; i < prepared.length; i++) {
			const row = prepared[i];
			const result =
				results.find((r) => r.local_customer_id === row.local_customer_id) ||
				results.find((r) => r.idempotency_key === row.idempotency_key) ||
				results[i] || {
					status: "FAILED",
					message: __("Missing result for customer sync"),
				};

			if (result.status === "SYNCED" && result.server_customer_name) {
				await store.mark_synced(row, result.server_customer_name, {
					server_address_name: result.server_address_name || null,
				});

				// Remap any queued invoices still pointing at the local customer id
				const pending = await nozom_pos.offline.tx_queue.list_pending();
				for (const tx of pending) {
					if (tx.customer === row.local_customer_id || tx.local_customer_id === row.local_customer_id) {
						await nozom_pos.offline.tx_queue.update(tx.id, {
							customer: result.server_customer_name,
							local_customer_id: row.local_customer_id,
							customer_name: tx.customer_name,
						});
					}
				}
				synced += 1;
			} else if (
				result.status === "CONFLICT" ||
				result.error_code === "VALIDATION_FAILED"
			) {
				const msg = result.message || result.error_code || "";
				const phone_like =
					/phone|هاتف|invalidphonenumber/i.test(cstr(msg)) &&
					cstr(row?.payload?.mobile_no || "").trim();
				if (phone_like && store.scrub_phone_and_requeue) {
					const scrub = await store.scrub_phone_and_requeue(row);
					if (scrub?.scrubbed) {
						console.info("NOZOM POS STAGE 35: Invalid phone removed + retry", scrub.previous);
						failed += 1; // leave QUEUED for next flush; do not permanent-block
						continue;
					}
				}
				await store.mark_failed(row, msg || __("Customer sync conflict"), true, {
					error_code: result.error_code || "VALIDATION_FAILED",
					permanent: true,
				});
				conflicts += 1;
			} else {
				await store.mark_failed(
					row,
					result.message || result.error_code || __("Customer sync failed"),
					false,
					{ error_code: result.error_code || null }
				);
				failed += 1;
			}
		}

		return { synced, failed, conflicts };
	}

	async function flush_addresses({ limit = 20 } = {}) {
		const store = nozom_pos.offline.address_store;
		if (!store?.list_ready) return { synced: 0, failed: 0, conflicts: 0 };

		const batch = await store.list_ready(limit);
		if (!batch.length) return { synced: 0, failed: 0, conflicts: 0 };

		// Resolve local customer → server customer before address sync
		const resolved_batch = [];
		for (const row of batch) {
			const payload = { ...(row.payload || {}), ...row };
			if (
				payload.local_customer_id &&
				nozom_pos.offline.customer_store?.is_local_id?.(payload.local_customer_id)
			) {
				const server = await nozom_pos.offline.customer_store.resolve_server_name(
					row.pos_profile,
					payload.local_customer_id
				);
				if (!server) {
					await store.mark_failed(
						row,
						__("Customer must sync before Address."),
						false
					);
					continue;
				}
				payload.server_customer_name = server;
				payload.customer = server;
			}
			resolved_batch.push({ row, payload });
		}

		if (!resolved_batch.length) return { synced: 0, failed: batch.length, conflicts: 0 };

		const request = nozom_pos.offline.request;
		let response = null;
		try {
			const r = request
				? await request.call({
						method: "nozom_pos.api.address.sync_addresses",
						args: { payloads: resolved_batch.map((x) => ({ ...x.row, payload: x.payload })) },
						timeout_ms: 12000,
						timeout_label: "address_sync",
				  })
				: await new Promise((resolve, reject) => {
						frappe.call({
							method: "nozom_pos.api.address.sync_addresses",
							args: { payloads: resolved_batch.map((x) => ({ ...x.row, payload: x.payload })) },
							freeze: false,
							callback: (res) => resolve(res),
							error: (err) => reject(err),
						});
				  });
			response = r.message || { results: [] };
			nozom_pos.offline.network.mark_reachable({ reason: "address_sync_ok" });
		} catch (err) {
			nozom_pos.offline.network.mark_unreachable({ reason: "address_sync_transport" });
			for (const { row } of resolved_batch) {
				await store.mark_failed(row, err?.message || __("Network error while syncing addresses"));
			}
			return { synced: 0, failed: resolved_batch.length, conflicts: 0 };
		}

		const results = response.results || [];
		let synced = 0;
		let failed = 0;
		let conflicts = 0;

		for (let i = 0; i < resolved_batch.length; i++) {
			const { row } = resolved_batch[i];
			const result =
				results.find((r) => r.local_address_id === row.local_address_id) ||
				results.find((r) => r.idempotency_key === row.idempotency_key) ||
				results[i] || {
					status: "FAILED",
					message: __("Missing result for address sync"),
				};

			if (result.status === "SYNCED" && result.server_address_name) {
				await store.mark_synced(row, result.server_address_name, {
					server_customer_name: result.server_customer_name,
					modified: result.modified,
				});

				const pending = await nozom_pos.offline.tx_queue.list_pending();
				for (const tx of pending) {
					if (
						tx.local_address_id === row.local_address_id ||
						tx.customer_address === row.local_address_id ||
						tx.shipping_address_name === row.local_address_id
					) {
						await nozom_pos.offline.tx_queue.update(tx.id, {
							customer_address: result.server_address_name,
							shipping_address_name: result.server_address_name,
							local_address_id: row.local_address_id,
						});
					}
				}
				synced += 1;
			} else if (result.status === "CONFLICT") {
				await store.mark_failed(row, result.message || result.error_code, true);
				conflicts += 1;
			} else {
				await store.mark_failed(row, result.message || result.error_code || __("Address sync failed"));
				failed += 1;
			}
		}

		return { synced, failed, conflicts };
	}

	async function flush({ limit = 10 } = {}) {
		// Same-tab guard BEFORE any await — prevents reentry from reconnect/timers.
		if (running) return { skipped: true, reason: "already_running" };
		running = true;
		let lease = null;
		let summary = {
			synced: 0,
			failed: 0,
			conflicts: 0,
			batch_size: 0,
			customers: null,
			addresses: null,
			drafts: null,
			tab_id: TAB_ID,
		};

		try {
			const scope = authorized_controller_scope();
			if (!scope) {
				return { skipped: true, reason: "missing_authorized_scope" };
			}
			summary.scope = scope;

			// Avoid unnecessary network when there is no pending work for this scope.
			if (!(await has_pending(scope))) {
				return { skipped: true, reason: "no_pending_work" };
			}

			const verified = await verify_session_before_sync();
			if (!verified.ok) {
				nozom_pos.offline.boot?.set_readiness?.(
					"auth_required",
					__("Authorization verification required")
				);
				schedule_retry(next_delay(current_delay_ms || DELAYS_MS[0]));
				return { skipped: true, reason: verified.reason || "auth_required" };
			}
			if (!nozom_pos.offline.network.is_online()) {
				schedule_retry(current_delay_ms || DELAYS_MS[0]);
				return { offline: true };
			}

			lease = await acquire_lease();
			if (!lease?.ok) {
				return { skipped: true, reason: lease?.reason || "lease_held_by_other_tab" };
			}

			if (!(await renew_lease(lease))) {
				return { skipped: true, reason: "lease_ownership_lost" };
			}

			// Recover abandoned SYNCING rows for this authorized scope before flush.
			await nozom_pos.offline.tx_queue.recover_stale_syncing?.({
				max_age_ms: 120000,
				scope,
			});

			// Customer → Address → Draft/Invoice
			summary.customers = await flush_customers({ limit: 20 });
			if (!(await renew_lease(lease))) {
				return { skipped: true, reason: "lease_ownership_lost", ...summary };
			}
			summary.addresses = await flush_addresses({ limit: 20 });
			if (!(await renew_lease(lease))) {
				return { skipped: true, reason: "lease_ownership_lost", ...summary };
			}
			summary.drafts = await flush_drafts({ limit: 20 });
			if (!(await renew_lease(lease))) {
				return { skipped: true, reason: "lease_ownership_lost", ...summary };
			}

			const ready = await nozom_pos.offline.tx_queue.list_ready(limit, scope);
			const batch = [];
			for (const tx of ready) {
				try {
					const resolved = await nozom_pos.offline.customer_store.ensure_invoice_customer(tx);
					let next = { ...tx, ...resolved };

					// Address dependency: local address must sync before invoice
					const local_addr =
						next.local_address_id ||
						(nozom_pos.offline.address_store?.is_local_id?.(next.customer_address)
							? next.customer_address
							: null) ||
						(nozom_pos.offline.address_store?.is_local_id?.(next.shipping_address_name)
							? next.shipping_address_name
							: null);
					if (local_addr && nozom_pos.offline.address_store?.is_local_id?.(local_addr)) {
						const server_addr = await nozom_pos.offline.address_store.resolve_server_name(
							next.pos_profile,
							local_addr
						);
						if (!server_addr) {
							await nozom_pos.offline.tx_queue.update(tx.id, {
								last_error: __("Address must sync before the invoice."),
								status: "QUEUED",
								sync_status: "QUEUED",
							});
							continue;
						}
						// Remap only the local address fields that actually matched —
						// never force billing and shipping to the same server name.
						const patch = { local_address_id: local_addr };
						if (
							nozom_pos.offline.address_store?.is_local_id?.(next.customer_address) &&
							next.customer_address === local_addr
						) {
							patch.customer_address = server_addr;
							next.customer_address = server_addr;
						}
						if (
							nozom_pos.offline.address_store?.is_local_id?.(
								next.shipping_address_name
							) &&
							next.shipping_address_name === local_addr
						) {
							patch.shipping_address_name = server_addr;
							next.shipping_address_name = server_addr;
						}
						next = { ...next, ...patch };
					}

					if (next.customer !== tx.customer || next.customer_address !== tx.customer_address) {
						await nozom_pos.offline.tx_queue.update(
							tx.id,
							{
								customer: next.customer,
								local_customer_id: next.local_customer_id || tx.local_customer_id,
								customer_address: next.customer_address,
								shipping_address_name: next.shipping_address_name,
								local_address_id: next.local_address_id || tx.local_address_id,
							},
							scope
						);
					}
					batch.push(next);
				} catch (dep_err) {
					// Leave invoice queued — customer/address dependency not ready
					await nozom_pos.offline.tx_queue.update(tx.id, {
						last_error: dep_err.message,
						status: "QUEUED",
						sync_status: "QUEUED",
					});
				}
			}

			if (!batch.length) {
				current_delay_ms = DELAYS_MS[0];
				if (await has_pending()) schedule_retry(next_delay(current_delay_ms));
				return summary;
			}

			for (const tx of batch) {
				await nozom_pos.offline.tx_queue.update(
					tx.id,
					{ status: "SYNCING", sync_status: "SYNCING" },
					scope
				);
			}
			await refresh_ui(scope);

			// Renew lease during long request window.
			if (!(await renew_lease(lease))) {
				return { skipped: true, reason: "lease_ownership_lost", ...summary };
			}

			const request = nozom_pos.offline.request;
			let response = null;
			try {
				const r = request
					? await request.call({
							method: "nozom_pos.api.offline.sync_transactions",
							args: { payloads: batch },
							timeout_ms: 12000,
							timeout_label: "sync",
					  })
					: await new Promise((resolve, reject) => {
							frappe.call({
								method: "nozom_pos.api.offline.sync_transactions",
								args: { payloads: batch },
								freeze: false,
								callback: (res) => resolve(res),
								error: (err) => reject(err),
							});
					  });
				response = r.message || { results: [] };
				nozom_pos.offline.network.mark_reachable({ reason: "sync_ok" });
			} catch (err) {
				const request = nozom_pos.offline.request;
				if (request?.is_network_failure?.(err)) {
					nozom_pos.offline.network.mark_unreachable({ reason: "sync_transport" });
				} else {
					nozom_pos.offline.network.mark_reachable({ reason: "sync_app_error" });
				}
				for (const tx of batch) {
					const message =
						request?.extract_frappe_error?.(err) ||
						err?.message ||
						__("Network error while syncing");
					const is_network = request?.is_network_failure?.(err);
					if (is_network) {
						await nozom_pos.offline.tx_queue.mark_failed(
							tx.id,
							message,
							cint(tx.retry_count) + 1
						);
					} else {
						await nozom_pos.offline.tx_queue.update(tx.id, {
							status: "CONFLICT",
							sync_status: "CONFLICT",
							last_error: message,
							error_code: "VALIDATION_FAILED",
							retry_count: cint(tx.retry_count) + 1,
							next_retry_at: null,
						});
					}
				}
				summary.failed = batch.length;
				if (request?.is_network_failure?.(err)) {
					schedule_retry(next_delay(current_delay_ms));
				}
				return summary;
			}

			const results = response.results || [];
			summary.batch_size = results.length;
			summary.synced = cint(response.synced);
			summary.failed = cint(response.failed);
			summary.conflicts = cint(response.conflicts);

			const by_key = {};
			const by_local = {};
			results.forEach((result) => {
				if (result.idempotency_key) by_key[result.idempotency_key] = result;
				if (result.local_uuid) by_local[result.local_uuid] = result;
			});

			// Stop applying results if ownership was lost mid-flight —
			// prevent stale workers overwriting final queue states.
			if (!(await renew_lease(lease))) {
				return { skipped: true, reason: "lease_ownership_lost", ...summary };
			}

			for (const tx of batch) {
				const result =
					by_local[tx.id] ||
					by_local[tx.local_uuid] ||
					by_key[tx.idempotency_key] || {
						status: "FAILED",
						message: __("Missing result for queued sale"),
					};

				await apply_result(tx, result, scope);

				// SYNCED: top-bar Sync status is enough — no success toast
				if (result.status === "CONFLICT") {
					const validation = result.error_code === "VALIDATION_FAILED";
					frappe.show_alert({
						message: validation
							? __("Sync Failed / Validation Error: {0}", [
									result.message || tx.local_receipt_no,
							  ])
							: __("Offline sale conflict: {0}", [
									result.message || tx.local_receipt_no,
							  ]),
						indicator: "red",
					});
				} else if (result.status === "FAILED") {
					frappe.show_alert({
						message: __("Sync Failed: {0}", [result.message || tx.local_receipt_no]),
						indicator: "orange",
					});
				}
			}

			if (summary.conflicts > 0) {
				nozom_pos.offline.status_ui.update({
					message: __("Tap Sync Queue to review conflicts"),
				});
			}

			if (await has_pending(scope)) {
				schedule_retry(DELAYS_MS[0]);
			} else {
				current_delay_ms = DELAYS_MS[0];
			}
		} finally {
			// Keep same-tab running guard active until lock release has completed.
			try {
				await release_lease(lease);
			} finally {
				running = false;
			}
			await refresh_ui(authorized_controller_scope());
		}

		return summary;
	}

	async function refresh_ui(scope = null) {
		const auth = scope || authorized_controller_scope();
		const counts = auth
			? await nozom_pos.offline.tx_queue.counts(auth)
			: { queued: 0, syncing: 0, failed: 0, conflicts: 0 };
		let cust = { queued: 0, failed: 0, conflicts: 0, syncing: 0 };
		let addr = { queued: 0, failed: 0, conflicts: 0, syncing: 0 };
		try {
			cust = (await nozom_pos.offline.customer_store?.counts?.()) || cust;
		} catch (e) {
			/* ignore */
		}
		try {
			addr = (await nozom_pos.offline.address_store?.counts?.()) || addr;
		} catch (e) {
			/* ignore */
		}
		// Include customer/address queues so Synced is never shown while deps pending.
		nozom_pos.offline.status_ui.update({
			online: nozom_pos.offline.network.is_online(),
			queued: cint(counts.queued) + cint(cust.queued) + cint(addr.queued),
			failed: cint(counts.failed) + cint(cust.failed) + cint(addr.failed),
			syncing: cint(counts.syncing) + cint(cust.syncing) + cint(addr.syncing),
			conflicts: cint(counts.conflicts) + cint(cust.conflicts) + cint(addr.conflicts),
		});
		if (nozom_pos.offline.refresh_status) {
			await nozom_pos.offline.refresh_status();
		}
	}

	function clear_schedule() {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
	}

	function schedule_retry(delay_ms) {
		clear_schedule();
		current_delay_ms = cint(delay_ms) || DELAYS_MS[0];
		timer = setTimeout(async () => {
			timer = null;
			const pending = await has_pending();
			if (!pending) {
				current_delay_ms = DELAYS_MS[0];
				return;
			}
			// Soft reachability check only because we have work to do
			if (!nozom_pos.offline.network.is_online()) {
				await nozom_pos.offline.network.probe({ timeout_ms: 2500 });
			}
			if (nozom_pos.offline.network.is_online()) {
				await flush();
			} else {
				schedule_retry(next_delay(current_delay_ms));
			}
		}, current_delay_ms);
	}

	async function apply_result(tx, result, scope = null) {
		const auth = scope || authorized_controller_scope();
		if (result.status === "SYNCED") {
			const key_ok =
				!result.idempotency_key ||
				cstr(result.idempotency_key) === cstr(tx.idempotency_key);
			const local_ok =
				!result.local_uuid ||
				cstr(result.local_uuid) === cstr(tx.id) ||
				cstr(result.local_uuid) === cstr(tx.local_uuid);
			const identity_ok = key_ok && local_ok;
			const has_server = Boolean(result.name) && Boolean(result.doctype);
			const reconciled = result.financially_reconciled === true;

			if (!identity_ok || !has_server || !reconciled) {
				return nozom_pos.offline.tx_queue.update(
					tx.id,
					{
						status: "CONFLICT",
						sync_status: "CONFLICT",
						last_error: !reconciled
							? __("Server response missing financial reconciliation.")
							: __("Sync response identity does not match queued sale."),
						error_code: "RESULT_INTEGRITY",
						server_doctype: result.doctype || tx.server_doctype || null,
						server_name: result.name || tx.server_name || null,
						financial_differences:
							result.differences || result.financial_differences || null,
						financial_expected: result.expected || null,
						financial_actual: result.actual || null,
						retry_count: cint(tx.retry_count) + 1,
						next_retry_at: null,
					},
					auth
				);
			}

			// Durable queue update FIRST — only then volatile reconciliation.
			const updated = await nozom_pos.offline.tx_queue.update(
				tx.id,
				{
					status: "SYNCED",
					sync_status: "SYNCED",
					server_doctype: result.doctype,
					server_name: result.name,
					financially_reconciled: true,
					last_error: null,
					error_code: null,
					next_retry_at: null,
					synced_at: new Date().toISOString(),
				},
				auth
			);
			if (!updated || updated.status !== "SYNCED") {
				return nozom_pos.offline.tx_queue.update(
					tx.id,
					{
						status: "CONFLICT",
						sync_status: "CONFLICT",
						last_error: __("Durable queue update failed after server sync."),
						error_code: "QUEUE_WRITE_FAILED",
						server_doctype: result.doctype,
						server_name: result.name,
					},
					auth
				);
			}
			try {
				const sync = nozom_pos.offline.volatile_sync;
				if (sync?.refresh_after_invoice && result.name) {
					Promise.resolve(
						sync.refresh_after_invoice({
							controller: window.cur_pos,
							invoice_name: result.name,
							doctype: result.doctype || "POS Invoice",
							local_invoice_id: tx.id || tx.local_uuid || tx.local_receipt_no,
						})
					).catch((e) => console.warn("NOZOM POS volatile post-sync refresh:", e));
				}
			} catch (e) {
				/* refresh failure must not affect sync result */
			}
			return updated;
		}

		if (result.status === "CONFLICT") {
			// Preserve financial differences — retry/discard must not conceal them.
			return nozom_pos.offline.tx_queue.update(
				tx.id,
				{
					status: "CONFLICT",
					sync_status: "CONFLICT",
					last_error: result.message || result.error_code,
					error_code: result.error_code || "BUSINESS_CONFLICT",
					server_doctype: result.doctype || tx.server_doctype || null,
					server_name: result.name || tx.server_name || null,
					financial_differences:
						result.differences || result.financial_differences || null,
					financial_expected: result.expected || null,
					financial_actual: result.actual || null,
					retry_count: cint(tx.retry_count) + 1,
					next_retry_at: null,
				},
				auth
			);
		}

		const retry_count = cint(tx.retry_count) + 1;
		return nozom_pos.offline.tx_queue.mark_failed(
			tx.id,
			result.message || result.error_code || __("Sync failed"),
			retry_count,
			auth
		);
	}

	let last_verified_at = 0;

	async function verify_session_before_sync({ force = false } = {}) {
		// Do not treat no_controller or cached session alone as authorized.
		const scope = authorized_controller_scope();
		if (!scope) {
			return { ok: false, reason: "missing_authorized_scope" };
		}
		const net = nozom_pos.offline.network;
		if (!force && net?.is_online?.() && Date.now() - last_verified_at < 15000) {
			return { ok: true, cached: true, scope };
		}
		const reachable = await net.probe({ timeout_ms: 3000 });
		if (!reachable) return { ok: false, reason: "unreachable" };
		try {
			if (!scope.user || scope.user === "Guest") {
				return { ok: false, reason: "unauthenticated" };
			}
			last_verified_at = Date.now();
			return { ok: true, scope };
		} catch (e) {
			return { ok: false, reason: String(e.message || e) };
		}
	}

	async function on_browser_online() {
		// Schedule only — never call flush inline from network events (prevents recursion).
		const pending = await has_pending();
		if (pending) {
			current_delay_ms = DELAYS_MS[0];
			schedule_retry(800);
		}

		// Stage 58 — reconnect without pending queue work: one bounded authenticated
		// reachability check (no polling, no per-item ping, no cart mutation).
		try {
			const net = nozom_pos.offline.network;
			if (!net?.is_online?.()) {
				await net?.probe_authenticated?.({ timeout_ms: 3000 });
			}
			const controller = window.cur_pos;
			const scope = authorized_controller_scope() || {
				pos_profile: controller?.pos_profile,
				company: controller?.company,
				pos_opening: controller?.pos_opening,
				user: frappe.session.user,
			};
			await nozom_pos.offline.checkout_identity?.run_recovery?.(scope, {
				controller,
			});
			await controller?.recover_unresolved_checkouts?.({ reason: "browser_online" });
		} catch (e) {
			console.warn("NOZOM POS reconnect recovery:", e);
		}
	}

	function start() {
		if (!net_bound) {
			net_bound = true;
			nozom_pos.offline.network.on_change((net) => {
				if (net.online) {
					on_browser_online();
				} else {
					has_pending().then((pending) => {
						if (pending) schedule_retry(DELAYS_MS[0]);
					});
				}
			});
		}

		// If queue already has work at boot, schedule a conservative retry.
		has_pending().then((pending) => {
			if (pending) schedule_retry(DELAYS_MS[0]);
		});
	}

	return {
		set_ctx,
		start,
		flush,
		refresh_ui,
		on_browser_online,
		schedule_retry,
		acquire_lease,
		release_lease,
		TAB_ID,
	};
})();

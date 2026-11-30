frappe.provide("nozom_pos.offline");

/**
 * Startup preload / Stage 74 automatic startup synchronization.
 *
 * Every POS screen init (and authenticated reconnect) runs a single online
 * startup sync when the backend is reachable: verify revisions/manifests,
 * renew offline pricing policy, download only when masters changed, refresh
 * volatile stock/balances, and publish offline readiness.
 *
 * Manual Refresh Items remains for mid-session explicit catalog refresh.
 * Auth failures fail closed — never silently load unauthorized data.
 * Never extends pricing validity locally without server verification.
 */
nozom_pos.offline.preload = (() => {
	let startup_sync_inflight = null;
	let startup_sync_scope = null;

	class CatalogAuthorizationError extends Error {
		constructor(message, code = "authorization") {
			super(message);
			this.name = "CatalogAuthorizationError";
			this.code = code;
			this.is_authorization = true;
		}
	}

	function is_authorization_failure(err) {
		if (!err) return false;
		if (err.is_authorization || err instanceof CatalogAuthorizationError) return true;
		const status = cint(err.httpStatus || err.status || err.status_code || err.xhr?.status);
		if (status === 401 || status === 403 || status === 417) return true;
		const msg = String(err.message || err.exc || err || "").toLowerCase();
		return (
			msg.includes("permission") ||
			msg.includes("not permitted") ||
			msg.includes("not assigned to pos profile") ||
			msg.includes("authentication") ||
			msg.includes("scope identity mismatch") ||
			msg.includes("not authorized") ||
			msg.includes("login") ||
			msg.includes("forbidden")
		);
	}

	async function resolve_controller_scope(controller) {
		const settings = controller.settings || {};
		const price_list =
			settings.selling_price_list || controller.frm?.doc?.selling_price_list || "";
		const warehouse = settings.warehouse || controller.frm?.doc?.set_warehouse || "";
		const company = controller.company || settings.company || controller.frm?.doc?.company || "";
		return nozom_pos.offline.catalog.resolve_scope_key({
			pos_profile: controller.pos_profile,
			price_list,
			warehouse,
			company,
		});
	}

	async function light_auth_validity_check(controller, scope, meta) {
		const snap = nozom_pos.offline.catalog_snapshot;
		const settings = controller.settings || {};
		const price_list =
			settings.selling_price_list || controller.frm?.doc?.selling_price_list || "";
		let resp;
		try {
			resp = await snap._fetch_manifest({
				pos_profile: controller.pos_profile,
				price_list,
			});
		} catch (e) {
			if (is_authorization_failure(e)) {
				throw new CatalogAuthorizationError(String(e.message || e), "manifest_denied");
			}
			throw e;
		}
		const manifest = resp.message || resp;
		if (!manifest?.catalog_revision || !manifest.scope) {
			throw new Error("Invalid catalog validity manifest");
		}
		try {
			snap.assert_scope_identity_compatible(
				{
					site: meta?.site,
					user: meta?.user,
					company: meta?.company,
					pos_profile: meta?.pos_profile || controller.pos_profile,
					warehouse: meta?.warehouse,
					price_list: meta?.price_list || price_list,
				},
				manifest.scope
			);
		} catch (e) {
			throw new CatalogAuthorizationError(String(e.message || e), "scope_mismatch");
		}
		return {
			content_revision_changed:
				cstr_safe(manifest.catalog_revision) !== cstr_safe(meta?.catalog_revision),
			eligibility_changed:
				cstr_safe(manifest.eligibility_revision || "") !==
				cstr_safe(meta?.eligibility_revision || ""),
			manifest,
		};
	}

	function cstr_safe(value) {
		return value == null ? "" : String(value).trim();
	}

	function is_pricing_policy_valid(policy) {
		return Boolean(nozom_pos.offline.local_pricing?.is_pricing_policy_valid?.(policy));
	}

	async function apply_server_pricing_policy(scope, mem, manifest, meta) {
		const snap = nozom_pos.offline.catalog_snapshot;
		const policy = manifest?.pricing_policy;
		if (!policy) {
			throw new Error("Manifest missing pricing_policy");
		}
		const updated = await snap.renew_pricing_policy_on_active(scope, policy, {
			catalog_revision: manifest.catalog_revision || meta?.catalog_revision,
			eligibility_revision: manifest.eligibility_revision,
		});
		mem?.update_pricing_policy?.(updated.pricing_policy, {
			last_successful_sync_at: updated.last_successful_sync_at,
			last_policy_renewed_at: updated.last_policy_renewed_at,
			catalog_revision: updated.catalog_revision,
		});
		return updated;
	}

	/**
	 * Stage 74 catalog startup:
	 * - Missing complete snapshot → download once online.
	 * - Online: verify manifests; auto-download when content/eligibility changed.
	 * - Revision unchanged but policy expired/stale → renew policy only.
	 * - Revision unchanged + valid policy → verify + refresh policy from server (no pages).
	 * - Auth failures fail closed; transport failures keep last-known-good.
	 */
	async function ensure_memory_catalog(controller) {
		const snap = nozom_pos.offline.catalog_snapshot;
		const mem = nozom_pos.offline.memory_catalog;
		const online = Boolean(nozom_pos.offline.network?.is_online?.());
		const { scope, parts } = await resolve_controller_scope(controller);
		const summary = {
			scope,
			loaded: false,
			downloaded: false,
			skipped_download: false,
			pricing_policy_renewed: false,
			verified: false,
			offline: !online,
			errors: [],
			authorization_denied: false,
			pending_manual_refresh: false,
		};

		const has_complete = await snap.has_complete_snapshot(scope);

		if (has_complete) {
			let needs_download = false;
			let validity = null;
			let meta = null;
			if (online) {
				try {
					meta = await snap.get_active_meta(scope);
					validity = await light_auth_validity_check(controller, scope, meta);
					needs_download =
						validity.eligibility_changed || validity.content_revision_changed;
					if (!needs_download) {
						const local_expired = !is_pricing_policy_valid(meta?.pricing_policy);
						try {
							await apply_server_pricing_policy(
								scope,
								mem,
								validity.manifest,
								meta
							);
							summary.pricing_policy_renewed = true;
							summary.verified = true;
							summary.skipped_download = true;
							if (local_expired) {
								summary.pricing_policy_was_expired = true;
							}
						} catch (renew_err) {
							summary.errors.push(
								"pricing_policy_renew: " + (renew_err.message || renew_err)
							);
						}
					}
				} catch (e) {
					if (is_authorization_failure(e)) {
						summary.authorization_denied = true;
						summary.errors.push("catalog_auth: " + (e.message || e));
						mem.clear();
						return summary;
					}
					// Genuine transport failure — keep authorized complete snapshot.
					summary.errors.push("catalog_validity: " + (e.message || e));
				}
			}

			if (needs_download && online) {
				try {
					await snap.refresh_catalog_from_controller(controller);
					summary.downloaded = true;
					summary.verified = true;
					summary.auto_startup_refresh = true;
				} catch (e) {
					if (is_authorization_failure(e)) {
						summary.authorization_denied = true;
						summary.errors.push("catalog_auth: " + (e.message || e));
						mem.clear();
						return summary;
					}
					summary.errors.push("catalog_refresh: " + (e.message || e));
				}
			} else if (!summary.verified && !summary.downloaded) {
				summary.skipped_download = true;
			}

			const loaded = await mem.load_from_active_snapshot(parts);
			summary.loaded = Boolean(loaded?.ok);
			if (!loaded?.ok) summary.errors.push("memory_load: " + (loaded?.reason || "failed"));
			else if (summary.pricing_policy_renewed && validity?.manifest?.pricing_policy) {
				// load_from_active_snapshot re-reads meta — renew already persisted.
				mem.update_pricing_policy?.(
					loaded.catalog?.pricing_policy || validity.manifest.pricing_policy,
					{ last_successful_sync_at: loaded.catalog?.meta?.last_successful_sync_at }
				);
			}
			return summary;
		}

		if (!online) {
			summary.errors.push("offline_no_complete_snapshot");
			mem.clear();
			return summary;
		}

		try {
			await snap.refresh_catalog_from_controller(controller);
			summary.downloaded = true;
			summary.verified = true;
			const loaded = await mem.load_from_active_snapshot(parts);
			summary.loaded = Boolean(loaded?.ok);
			if (!loaded?.ok) summary.errors.push("memory_load: " + (loaded?.reason || "failed"));
		} catch (e) {
			if (is_authorization_failure(e)) {
				summary.authorization_denied = true;
				mem.clear();
			}
			summary.errors.push("catalog_snapshot: " + (e.message || e));
			if (!summary.authorization_denied) {
				/* leave memory cleared when no prior complete snapshot */
				mem.clear();
			}
		}
		return summary;
	}

	/**
	 * Stage 74 customers/addresses startup — auto-refresh when content or
	 * eligibility revisions change; reuse complete verified generations otherwise.
	 */
	async function ensure_memory_customers(controller) {
		const snap = nozom_pos.offline.customer_snapshot;
		const mem = nozom_pos.offline.memory_customers;
		const online = Boolean(nozom_pos.offline.network?.is_online?.());
		const settings = controller.settings || {};
		const company =
			controller.company || settings.company || controller.frm?.doc?.company || "";
		const parts = snap.resolve_scope_parts({
			pos_profile: controller.pos_profile,
			company,
			settings,
		});
		const scope = snap.scope_key(parts);
		const summary = {
			scope,
			loaded: false,
			downloaded: false,
			skipped_download: false,
			offline: !online,
			errors: [],
			authorization_denied: false,
			pending_manual_refresh: false,
			verified: false,
		};

		const has_complete = await snap.has_complete_snapshot(scope);
		if (has_complete) {
			let needs_download = false;
			if (online) {
				try {
					const meta = await snap.get_active_meta(scope);
					const resp = await snap._fetch_manifest({ pos_profile: controller.pos_profile });
					const manifest = resp.message || resp;
					if (!manifest?.content_revision && !manifest?.catalog_revision) {
						throw new Error("Invalid customers validity manifest");
					}
					snap.assert_scope_identity_compatible(parts, manifest.scope);
					const content_changed =
						cstr_safe(manifest.content_revision || manifest.catalog_revision) !==
						cstr_safe(meta?.content_revision);
					const eligibility_changed =
						cstr_safe(manifest.eligibility_revision || "") !==
						cstr_safe(meta?.eligibility_revision || "");
					needs_download = content_changed || eligibility_changed;
					if (!needs_download) {
						summary.skipped_download = true;
						summary.verified = true;
					}
				} catch (e) {
					if (is_authorization_failure(e)) {
						summary.authorization_denied = true;
						summary.errors.push("customers_auth: " + (e.message || e));
						mem.clear();
						return summary;
					}
					summary.errors.push("customers_validity: " + (e.message || e));
				}
			}

			if (needs_download && online) {
				try {
					await snap.refresh_from_controller(controller);
					summary.downloaded = true;
					summary.verified = true;
					summary.auto_startup_refresh = true;
				} catch (e) {
					if (is_authorization_failure(e)) {
						summary.authorization_denied = true;
						summary.errors.push("customers_auth: " + (e.message || e));
						mem.clear();
						return summary;
					}
					summary.errors.push("customers_refresh: " + (e.message || e));
				}
			} else if (!summary.downloaded) {
				summary.skipped_download = true;
			}

			const loaded = await mem.load_from_active_snapshot({
				pos_profile: controller.pos_profile,
				company,
				settings,
			});
			summary.loaded = Boolean(loaded?.ok);
			if (!loaded?.ok) summary.errors.push("customers_memory: " + (loaded?.reason || "failed"));
			return summary;
		}

		if (!online) {
			summary.errors.push("offline_no_complete_customers_snapshot");
			mem.clear();
			return summary;
		}

		try {
			await snap.refresh_from_controller(controller);
			summary.downloaded = true;
			summary.verified = true;
			const loaded = await mem.load_from_active_snapshot({
				pos_profile: controller.pos_profile,
				company,
				settings,
			});
			summary.loaded = Boolean(loaded?.ok);
			if (!loaded?.ok) summary.errors.push("customers_memory: " + (loaded?.reason || "failed"));
		} catch (e) {
			if (is_authorization_failure(e)) {
				summary.authorization_denied = true;
				mem.clear();
			}
			summary.errors.push("customers_snapshot: " + (e.message || e));
			mem.clear();
		}
		return summary;
	}

	async function refresh_customers_master(controller, { on_progress, on_success } = {}) {
		const snap = nozom_pos.offline.customer_snapshot;
		const mem = nozom_pos.offline.memory_customers;
		const previous = mem?.get_active?.() || null;
		try {
			const result = await snap.refresh_from_controller(controller, { on_progress });
			if (result?.skipped) return result;
			const settings = controller.settings || {};
			const company =
				controller.company || settings.company || controller.frm?.doc?.company || "";
			const loaded = await mem.load_from_active_snapshot({
				pos_profile: controller.pos_profile,
				company,
				settings,
			});
			if (!loaded?.ok) {
				if (previous) {
					mem.swap_from_rows({
						scope: previous.scope,
						customers: previous.ordered,
						addresses: [...previous.addresses_by_customer.values()].flat(),
						meta: previous.meta,
					});
				}
				return { ok: false, reason: loaded?.reason || "memory_load_failed", result };
			}
			const outcome = { ok: true, ...result, memory_loaded: true };
			if (typeof on_success === "function") await on_success(outcome);
			return outcome;
		} catch (e) {
			if (previous && mem) {
				mem.swap_from_rows({
					scope: previous.scope,
					customers: previous.ordered,
					addresses: [...previous.addresses_by_customer.values()].flat(),
					meta: previous.meta,
				});
			}
			throw e;
		}
	}

	async function preload_all_inner(controller, { reason = "pos_init" } = {}) {
		nozom_pos.offline.boot?.set_readiness?.(
			"preparing",
			__("Preparing Offline"),
			{ reason }
		);

		if (!controller || !nozom_pos.offline.network?.is_online?.()) {
			if (controller) {
				const errors = [];
				let catalog = null;
				let customers = null;
				let volatile_restore = null;
				let offline_readiness = null;
				try {
					if (nozom_pos.offline.memory_catalog) {
						catalog = await ensure_memory_catalog(controller);
					}
				} catch (e) {
					errors.push(String(e.message || e));
				}
				try {
					if (nozom_pos.offline.memory_customers) {
						customers = await ensure_memory_customers(controller);
					}
				} catch (e) {
					errors.push(String(e.message || e));
				}
				try {
					volatile_restore = await nozom_pos.offline.boot?.restore_volatile?.(controller);
				} catch (e) {
					errors.push("volatile_restore: " + (e.message || e));
				}
				try {
					offline_readiness = await nozom_pos.offline.boot?.evaluate_cold_startup?.(controller);
					if (
						offline_readiness?.state === "incomplete" ||
						offline_readiness?.state === "auth_required" ||
						offline_readiness?.state === "not_ready"
					) {
						errors.push("offline_boot: " + (offline_readiness.message || offline_readiness.state));
					}
				} catch (e) {
					errors.push("offline_boot: " + (e.message || e));
				}
				try {
					await nozom_pos.offline.status_ui?.load_catalog_timestamp?.();
				} catch (e) {
					/* ignore */
				}
				return {
					skipped: true,
					offline: true,
					reason,
					catalog,
					customers,
					volatile_restore,
					offline_readiness,
					errors,
				};
			}
			return { skipped: true, reason };
		}

		const pos_profile = controller.pos_profile;
		const settings = controller.settings || {};
		const price_list = settings.selling_price_list || controller.frm?.doc?.selling_price_list;
		const catalog = nozom_pos.offline.catalog;
		const summary = {
			items: 0,
			item_groups: 0,
			customers: 0,
			addresses: 0,
			recent_orders: 0,
			catalog_snapshot: null,
			memory_catalog: null,
			customers_snapshot: null,
			memory_customers: null,
			errors: [],
		};

		try {
			await catalog.save_pos_config({
				pos_profile,
				company: controller.company,
				pos_opening: controller.pos_opening,
				settings,
				price_list,
			});
		} catch (e) {
			summary.errors.push("pos_config: " + (e.message || e));
		}

		try {
			if (controller.frm?.doc) {
				await catalog.cache_invoice_bootstrap(controller.frm, {
					pos_profile,
					settings,
				});
			}
		} catch (e) {
			summary.errors.push("bootstrap: " + (e.message || e));
		}

		try {
			const catalog_summary = await ensure_memory_catalog(controller);
			summary.catalog_snapshot = catalog_summary;
			summary.memory_catalog = catalog_summary;
			const mem = nozom_pos.offline.memory_catalog?.get_active?.();
			if (mem) {
				summary.items = mem.ordered?.length || 0;
				summary.item_groups = mem.groups?.length || 0;
			}
			(catalog_summary.errors || []).forEach((err) => summary.errors.push(err));
		} catch (e) {
			summary.errors.push("catalog_snapshot: " + (e.message || e));
		}

		try {
			const customers_summary = await ensure_memory_customers(controller);
			summary.customers_snapshot = customers_summary;
			summary.memory_customers = customers_summary;
			const memc = nozom_pos.offline.memory_customers?.get_active?.();
			if (memc) {
				summary.customers = memc.ordered?.length || 0;
				let addr_count = 0;
				for (const list of memc.addresses_by_customer.values()) addr_count += list.length;
				summary.addresses = addr_count;
			}
			(customers_summary.errors || []).forEach((err) => summary.errors.push(err));
		} catch (e) {
			summary.errors.push("customers: " + (e.message || e));
		}

		try {
			// Volatile stock/finance — separate from masters; do not redownload snapshots.
			if (nozom_pos.offline.volatile_sync?.ensure_initialized) {
				summary.volatile = await nozom_pos.offline.volatile_sync.ensure_initialized(controller);
			}
		} catch (e) {
			summary.errors.push("volatile: " + (e.message || e));
		}

		const online = !nozom_pos.offline.network || nozom_pos.offline.network.is_online();
		if (!online) {
			try {
				summary.volatile_restore = await nozom_pos.offline.boot?.restore_volatile?.(controller);
				summary.offline_readiness = await nozom_pos.offline.boot?.evaluate_cold_startup?.(
					controller
				);
				if (summary.offline_readiness?.state === "incomplete") {
					summary.errors.push(
						"offline_boot: " + (summary.offline_readiness.message || "incomplete")
					);
				}
			} catch (e) {
				summary.errors.push("offline_boot: " + (e.message || e));
			}
			try {
				// Printing readiness is independent of financial readiness.
				summary.print = await nozom_pos.offline.print_cache?.get_readiness?.({
					site: frappe.boot?.sitename || window.location?.hostname || "",
					user: frappe.session?.user || "",
					company: controller.company || "",
					pos_profile,
					invoice_doctype: controller.frm?.doctype || "POS Invoice",
					language: frappe.boot?.lang || "en",
				});
			} catch (e) {
				summary.errors.push("print_cache: " + (e.message || e));
			}
		} else {
			try {
				summary.recent_orders = await preload_recent_orders(controller, catalog);
			} catch (e) {
				summary.errors.push("recent_orders: " + (e.message || e));
			}
			try {
				summary.offline_boot = await nozom_pos.offline.boot?.prepare_after_online?.(controller);
				summary.offline_readiness = nozom_pos.offline.boot?.get_readiness?.();
			} catch (e) {
				summary.errors.push("offline_boot_prepare: " + (e.message || e));
			}
			try {
				// Authorized print package — revision check / fetch once at boot, not per invoice.
				summary.print = await nozom_pos.offline.print_cache?.refresh?.(controller, {
					force: false,
				});
			} catch (e) {
				summary.errors.push("print_prepare: " + (e.message || e));
			}
		}

		summary.reason = reason;

		await catalog.put_meta?.("preload_summary", {
			pos_profile,
			summary,
			cached_at: new Date().toISOString(),
		});

		try {
			await nozom_pos.offline.status_ui?.load_catalog_timestamp?.();
		} catch (e) {
			/* ignore */
		}

		if (nozom_pos.offline.refresh_status) {
			await nozom_pos.offline.refresh_status();
		}

		console.info("NOZOM POS startup sync complete", summary);
		return summary;
	}

	/**
	 * Single startup / reconnect lifecycle with concurrency protection.
	 * Concurrent callers share one in-flight promise (no duplicate jobs).
	 * Not async — returns the shared Promise directly so callers get identity equality.
	 */
	function run_startup_sync(controller, { reason = "pos_init" } = {}) {
		if (!controller) return Promise.resolve({ skipped: true, reason: "no_controller" });
		if (startup_sync_inflight) {
			return startup_sync_inflight;
		}
		const run = (async () => {
			try {
				const resolved = await resolve_controller_scope(controller);
				startup_sync_scope = resolved.scope;
			} catch (e) {
				startup_sync_scope = cstr_safe(controller.pos_profile) || "unknown";
			}
			return preload_all_inner(controller, { reason });
		})();
		startup_sync_inflight = run;
		run.finally(() => {
			if (startup_sync_inflight === run) {
				startup_sync_inflight = null;
				startup_sync_scope = null;
			}
		});
		return run;
	}

	async function preload_all(controller) {
		return run_startup_sync(controller, { reason: "pos_init" });
	}

	async function refresh_catalog(controller, { on_progress } = {}) {
		const snap = nozom_pos.offline.catalog_snapshot;
		const mem = nozom_pos.offline.memory_catalog;
		if (!snap?.refresh_catalog_from_controller) {
			throw new Error("catalog_snapshot module unavailable");
		}
		const previous = mem?.get_active?.() || null;
		try {
			const result = await snap.refresh_catalog_from_controller(controller, {
				on_progress,
			});
			if (result?.skipped) return result;
			const { parts } = await resolve_controller_scope(controller);
			const loaded = await mem.load_from_active_snapshot(parts);
			if (!loaded?.ok) {
				if (previous) {
					mem.swap_from_rows({
						scope: previous.scope,
						items: previous.ordered,
						groups: previous.groups,
						meta: previous.meta,
					});
				}
				return { ok: false, reason: loaded?.reason || "memory_load_failed", result };
			}
			return {
				ok: true,
				...result,
				memory_loaded: true,
				last_successful_sync_at: loaded.catalog?.meta?.last_successful_sync_at || null,
			};
		} catch (e) {
			if (previous && mem) {
				mem.swap_from_rows({
					scope: previous.scope,
					items: previous.ordered,
					groups: previous.groups,
					meta: previous.meta,
				});
			}
			throw e;
		}
	}

	/**
	 * Explicit Refresh Items integration.
	 * Success only after persistent activation AND successful memory init.
	 */
	async function refresh_items_catalog(controller, { on_success, on_progress } = {}) {
		const outcome = await refresh_catalog(controller, { on_progress });
		if (outcome?.ok && typeof on_success === "function") {
			await on_success(outcome);
		}
		return outcome;
	}

	/** Explicit Refresh Print Formats — not tied to item catalog refresh. */
	async function refresh_print_formats(controller, { force = true } = {}) {
		if (!nozom_pos.offline.print_cache?.refresh) {
			throw new Error("print_cache unavailable");
		}
		return nozom_pos.offline.print_cache.refresh(controller, { force });
	}

	async function preload_recent_orders(controller, catalog) {
		const r = await frappe.call({
			method: "nozom_pos.api.orders.get_past_order_list",
			args: { search_term: "", status: "Paid" },
		});
		const rows = r.message || [];
		await catalog.cache_recent_orders(rows, controller.pos_profile);
		return rows.length;
	}

	return {
		preload_all,
		run_startup_sync,
		ensure_memory_catalog,
		ensure_memory_customers,
		refresh_print_formats,
		is_startup_sync_in_flight: () => Boolean(startup_sync_inflight),
		_get_startup_sync_scope: () => startup_sync_scope,
		refresh_catalog,
		refresh_items_catalog,
		refresh_customers_master,
		CatalogAuthorizationError,
		is_authorization_failure,
	};
})();

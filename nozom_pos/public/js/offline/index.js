frappe.provide("nozom_pos.offline");

/**
 * Offline bootstrap — local-first.
 * Connectivity chatter is suppressed; top-bar status is the source of truth.
 */
nozom_pos.offline.init = async function init_offline_layer(ctx = {}) {
	const { wrapper, pos_profile, company, pos_opening, settings, price_list } = ctx;

	try {
		await nozom_pos.offline.db.open();
	} catch (e) {
		console.warn("NOZOM POS offline storage unavailable:", e);
		return null;
	}

	nozom_pos.offline.network.start();
	nozom_pos.install_toast_guard?.();

	if (!window.__nozom_pos_ajax_guard) {
		window.__nozom_pos_ajax_guard = true;
		$(document).on("ajaxError.nozom_pos", (_event, jqxhr) => {
			if (!$("body").hasClass("nozom-pos-page-active")) return;
			const status = cint(jqxhr?.status);
			// Only real transport / gateway failures flip Offline.
			// ValidationError (417), 403, 500-with-JSON, etc. must stay Online.
			if (status === 0 || status === 502 || status === 503 || status === 504) {
				const body = jqxhr?.responseJSON;
				if (body && (body._server_messages || body.exc_type || body.exc)) {
					nozom_pos.offline.network.mark_reachable({ reason: `ajax_app_${status}` });
					return;
				}
				nozom_pos.offline.network.mark_unreachable({ reason: `ajax_${status}` });
				nozom_pos.offline.request?.force_unfreeze?.();
			} else if (status > 0) {
				nozom_pos.offline.network.mark_reachable({ reason: `ajax_http_${status}` });
			}
		});
		$(document).on("ajaxSuccess.nozom_pos", (_event, _xhr, settings) => {
			if (!$("body").hasClass("nozom-pos-page-active")) return;
			const url = cstr(settings?.url || "");
			if (!url.includes("/api/") && !url.includes("cmd=")) return;
			nozom_pos.offline.network.mark_reachable({ reason: "ajax_ok" });
		});
	}

	const $wrapper = $(wrapper);
	nozom_pos.offline.status_ui.mount(ctx.page || null, $wrapper);

	const refresh_stats = async () => {
		try {
			const stats = await nozom_pos.offline.catalog.get_cache_stats(pos_profile);
			const scope = {
				pos_profile,
				company,
				pos_opening,
				user: frappe.session.user,
				site: frappe.boot?.sitename || window.location?.hostname || "",
			};
			const queue_counts = await nozom_pos.offline.tx_queue.counts(scope);
			const terminal = nozom_pos.offline.tx_queue.terminal_id?.() || "";
			let unresolved = 0;
			try {
				unresolved = cint(
					await nozom_pos.offline.checkout_identity?.count_unresolved?.(scope)
				);
			} catch (e) {
				unresolved = 0;
			}
			let cust_counts = { queued: 0, failed: 0, conflicts: 0, syncing: 0 };
			let addr_counts = { queued: 0, failed: 0, conflicts: 0, syncing: 0 };
			try {
				cust_counts =
					(await nozom_pos.offline.customer_store?.counts?.()) || cust_counts;
			} catch (e) {
				/* ignore */
			}
			try {
				addr_counts =
					(await nozom_pos.offline.address_store?.counts?.()) || addr_counts;
			} catch (e) {
				/* ignore */
			}
			// Stage 35 — Synced only when invoices AND customer/address queues are idle.
			nozom_pos.offline.status_ui.update({
				online: nozom_pos.offline.network.is_online(),
				queued:
					cint(queue_counts.queued) +
					unresolved +
					cint(cust_counts.queued) +
					cint(addr_counts.queued),
				failed:
					cint(queue_counts.failed) +
					cint(cust_counts.failed) +
					cint(addr_counts.failed),
				syncing:
					cint(queue_counts.syncing) +
					cint(cust_counts.syncing) +
					cint(addr_counts.syncing),
				conflicts:
					cint(queue_counts.conflicts) +
					cint(cust_counts.conflicts) +
					cint(addr_counts.conflicts),
				unresolved_checkouts: unresolved,
				cache_items: stats.item_count || 0,
				terminal_id: terminal,
			});
		} catch (e) {
			nozom_pos.offline.status_ui.update({
				online: nozom_pos.offline.network.is_online(),
			});
		}
	};

	if (!window.__nozom_pos_net_listener) {
		window.__nozom_pos_net_listener = true;
		nozom_pos.offline.network.on_change((net) => {
			nozom_pos.offline.status_ui.update({
				online: net.online,
				checking: false,
				message: "",
			});
			if (net.online) {
				nozom_pos.offline.request?.force_unfreeze?.();
				nozom_pos.offline.sync_worker.flush();
				// Stage 74: revalidate deps / pricing on reconnect (deduped with startup).
				if (!window.__nozom_pos_startup_reconnect_pending && window.cur_pos) {
					window.__nozom_pos_startup_reconnect_pending = true;
					Promise.resolve()
						.then(() =>
							nozom_pos.offline.preload?.run_startup_sync?.(window.cur_pos, {
								reason: "reconnect",
							})
						)
						.catch((e) => console.warn("NOZOM POS reconnect startup sync:", e))
						.finally(() => {
							window.__nozom_pos_startup_reconnect_pending = false;
						});
				}
				// Stage 43: one revision check after reconnect (no polling).
				if (!window.__nozom_pos_print_reconnect_pending) {
					window.__nozom_pos_print_reconnect_pending = true;
					Promise.resolve()
						.then(() =>
							nozom_pos.offline.print_cache?.on_reconnect?.(window.cur_pos)
						)
						.catch(() => {})
						.finally(() => {
							window.__nozom_pos_print_reconnect_pending = false;
						});
				}
			} else {
				nozom_pos.offline.request?.force_unfreeze?.();
				try {
					if (window.cur_pos) {
						nozom_pos.offline.boot?.evaluate_cold_startup?.(window.cur_pos);
					}
				} catch (e) {
					/* ignore */
				}
			}
		});
	}

	await nozom_pos.offline.catalog.save_pos_config({
		pos_profile,
		company,
		pos_opening,
		settings,
		price_list: price_list || settings?.selling_price_list,
	});

	// offline_admin_verifier_preload
	// Authorized administrators cache only a PBKDF2 verifier so failed
	// offline transactions can still be discarded after connectivity drops.
	// No plaintext admin password is stored in IndexedDB or localStorage.
	try {
		if (
			pos_profile &&
			nozom_pos.offline.admin_auth?.can_manage_offline_transactions?.()
		) {
			await nozom_pos.offline.admin_auth.refresh(pos_profile);
		}
	} catch (e) {
		// Do not block POS startup if verifier provisioning fails.
		console.warn(
			"NOZOM POS: offline admin verifier preload failed",
			e?.message || e
		);
	}


	nozom_pos.offline.sync_worker.set_ctx(ctx);
	nozom_pos.offline.sync_worker.start();

	try {
		await nozom_pos.offline.pwa.init();
	} catch (e) {
		console.warn("NOZOM POS PWA init failed:", e);
	}

	await refresh_stats();
	nozom_pos.offline.refresh_status = refresh_stats;

	if (nozom_pos.offline.network.is_online()) {
		frappe.call({
			method: "nozom_pos.api.offline.ensure_offline_fields",
			callback: () => {
				nozom_pos.offline.network.mark_reachable({ reason: "ensure_fields" });
			},
			error: (r) => {
				// ensure_offline_fields is best-effort — never flip POS Offline from it.
				const status = cint(r?.status || r?.xhr?.status || 0);
				if (status === 0 || status === 502 || status === 503 || status === 504) {
					nozom_pos.offline.network.mark_unreachable({ reason: "ensure_fields_transport" });
				} else {
					nozom_pos.offline.network.mark_reachable({ reason: "ensure_fields_app_error" });
				}
			},
		});
		nozom_pos.offline.sync_worker.flush();
	}

	return {
		refresh_status: refresh_stats,
	};
};

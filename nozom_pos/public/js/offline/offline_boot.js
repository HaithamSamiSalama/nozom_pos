frappe.provide("nozom_pos.offline");

/**
 * Stage 19 — authorized offline boot context + readiness verification.
 * Does not store passwords or reusable auth credentials.
 * Fails closed when essential preparation or offline authorization is missing.
 */
nozom_pos.offline.boot = (() => {
	const BOOT_ID_PREFIX = "offline_boot::";
	const SCHEMA = 1;
	// Conservative local validity window after last online verification (hours).
	const DEFAULT_VALIDITY_HOURS = 72;

	const readiness = {
		state: "unknown",
		message: "",
		details: {},
	};

	function boot_id({ site, user, company, pos_profile } = {}) {
		return [
			BOOT_ID_PREFIX + (site || frappe.boot?.sitename || window.location?.hostname || ""),
			user || frappe.session?.user || "",
			company || "",
			pos_profile || "",
		].join("::");
	}

	function now_iso() {
		return new Date().toISOString();
	}

	function set_readiness(state, message, details = {}) {
		// Normalize legacy states onto Stage 74 indicator vocabulary.
		let ui_state = state;
		if (state === "incomplete" || state === "auth_required") ui_state = "not_ready";
		if (state === "offline_mode") ui_state = "ready";
		if (state === "preparing") ui_state = "preparing";
		readiness.state = ui_state;
		readiness.message = message || "";
		readiness.details = details;
		try {
			nozom_pos.offline.status_ui?.update?.({
				offline_readiness: ui_state,
				offline_readiness_message: message || "",
				offline_readiness_detail: details?.detail || details?.reason || "",
			});
		} catch (e) {
			/* ignore */
		}
		return { ...readiness };
	}

	function get_readiness() {
		return { ...readiness };
	}

	async function request_persistent_storage() {
		try {
			if (navigator?.storage?.persist) {
				const granted = await navigator.storage.persist();
				return { supported: true, granted: Boolean(granted) };
			}
		} catch (e) {
			return { supported: false, granted: false, error: String(e.message || e) };
		}
		return { supported: false, granted: false };
	}

	function build_boot_record(controller, { entitlement = null } = {}) {
		const settings = controller?.settings || {};
		const user = frappe.session?.user || "";
		const site = frappe.boot?.sitename || window.location?.hostname || "";
		const pos_profile = controller?.pos_profile || settings.name || "";
		const company = controller?.company || settings.company || "";
		const verified_at = now_iso();
		const validity_hours = DEFAULT_VALIDITY_HOURS;
		const expires_at = new Date(
			Date.parse(verified_at) + validity_hours * 3600 * 1000
		).toISOString();

		return {
			id: boot_id({ site, user, company, pos_profile }),
			type: "offline_boot",
			schema_version: SCHEMA,
			site,
			user,
			company,
			pos_profile,
			warehouse: settings.warehouse || "",
			selling_price_list: settings.selling_price_list || "",
			currency: settings.currency || "",
			precision: settings.currency_precision ?? settings.float_precision ?? null,
			default_customer: settings.customer || "",
			payment_methods: (settings.payments || []).map((p) => ({
				mode_of_payment: p.mode_of_payment,
				default: p.default,
				allow_in_returns: p.allow_in_returns,
			})),
			tax_configuration: {
				taxes_and_charges: settings.taxes_and_charges || "",
				tax_category: settings.tax_category || "",
			},
			pos_opening: controller?.pos_opening || null,
			language: frappe.boot?.lang || document.documentElement.lang || "en",
			direction: document.documentElement.dir || "ltr",
			frm_doctype: settings.frm_doctype || "POS Invoice",
			offline_authorization: {
				// Snapshot of last online verification — not a reusable credential.
				verified_at,
				expires_at,
				validity_hours,
				user,
				pos_profile,
				company,
				pos_opening: controller?.pos_opening || null,
				entitlement_ok: entitlement?.ok !== false,
				entitlement_note:
					entitlement?.note ||
					"Offline use requires prior online preparation; remote revocation cannot be detected while offline.",
			},
			prepared_at: verified_at,
			app_version: window.nozom_pos?.__version__ || "",
			shell_version: "nozom-pos-sw-v2",
		};
	}

	async function persist_boot_context(controller, opts = {}) {
		set_readiness("preparing", __("Preparing Offline"));
		const record = build_boot_record(controller, opts);
		await nozom_pos.offline.db.put("config", record);
		await nozom_pos.offline.db.put("meta", {
			id: `offline_boot_meta::${record.pos_profile}::${record.user}`,
			boot_id: record.id,
			prepared_at: record.prepared_at,
			expires_at: record.offline_authorization.expires_at,
		});
		const persist = await request_persistent_storage();
		record.persistent_storage = persist;
		await nozom_pos.offline.db.put("config", record);

		// Also enrich legacy pos_config without passwords.
		try {
			await nozom_pos.offline.catalog?.save_pos_config?.({
				pos_profile: record.pos_profile,
				company: record.company,
				pos_opening: record.pos_opening,
				settings: controller.settings,
				price_list: record.selling_price_list,
				user: record.user,
			});
		} catch (e) {
			/* non-fatal */
		}

		return record;
	}

	async function load_boot_context({ pos_profile, user, company, site } = {}) {
		const id = boot_id({
			site: site || frappe.boot?.sitename || window.location?.hostname || "",
			user: user || frappe.session?.user || "",
			company: company || "",
			pos_profile: pos_profile || "",
		});
		return nozom_pos.offline.db.get("config", id);
	}

	function authorization_still_valid(boot) {
		const auth = boot?.offline_authorization;
		if (!auth?.expires_at || !auth?.verified_at) return false;
		if (auth.entitlement_ok === false) return false;
		const exp = Date.parse(auth.expires_at);
		if (!exp || Date.now() > exp) return false;
		const session_user = frappe.session?.user || "";
		if (boot.user && session_user && boot.user !== session_user) return false;
		return true;
	}

	async function verify_prepared_assets() {
		const details = { shell: false, catalog: false, customers: false, config: false };
		try {
			if ("caches" in window) {
				const keys = await caches.keys();
				details.shell = keys.some(
					(k) => k.startsWith("nozom-pos-assets-") || k.startsWith("nozom-pos-shell-")
				);
			} else {
				details.shell = true; // SW unsupported — do not block IDB-only recovery
			}
		} catch (e) {
			details.shell = false;
		}
		return details;
	}

	async function evaluate_cold_startup(controller) {
		const pos_profile = controller?.pos_profile || controller?.settings?.name;
		const company = controller?.company || controller?.settings?.company || "";
		const boot = await load_boot_context({
			pos_profile,
			company,
			user: frappe.session?.user,
		});

		if (!boot) {
			return set_readiness(
				"not_ready",
				__("Offline Not Ready"),
				{
					reason: "missing_boot",
					detail: __("Offline data incomplete. Open POS online once to prepare."),
				}
			);
		}

		if (!authorization_still_valid(boot)) {
			return set_readiness(
				"not_ready",
				__("Offline Not Ready"),
				{
					reason: "auth_expired_or_mismatch",
					boot_id: boot.id,
					detail: __("Authorization verification required. Connect to continue."),
				}
			);
		}

		const assets = await verify_prepared_assets();
		const mem_cat = nozom_pos.offline.memory_catalog?.get_active?.();
		const mem_cust = nozom_pos.offline.memory_customers?.get_active?.();
		const catalog_ok = Boolean(mem_cat?.ordered?.length || mem_cat?.by_code?.size);
		const customers_ok = mem_cust != null; // empty authorized set is valid
		const pricing_ok = Boolean(
			nozom_pos.offline.local_pricing?.is_pricing_policy_valid?.(mem_cat?.pricing_policy)
		);

		assets.catalog = catalog_ok;
		assets.customers = customers_ok;
		assets.pricing_policy = pricing_ok;
		assets.config = true;

		// Stage 35 — Offline Ready requires stock observations when catalog has stock items.
		let has_stock_items = false;
		try {
			const by_code = mem_cat?.by_code;
			if (by_code && typeof by_code.values === "function") {
				for (const row of by_code.values()) {
					if (cint(row?.is_stock_item)) {
						has_stock_items = true;
						break;
					}
				}
			} else if (Array.isArray(mem_cat?.ordered)) {
				has_stock_items = mem_cat.ordered.some((row) => cint(row?.is_stock_item));
			}
		} catch (e) {
			has_stock_items = true; // fail closed when catalog shape is unexpected
		}
		const stock_ok =
			!has_stock_items ||
			Boolean(nozom_pos.offline.volatile_stock?.has_observations?.());
		assets.stock = stock_ok;

		if (!catalog_ok) {
			return set_readiness(
				"not_ready",
				__("Offline Not Ready"),
				{
					reason: "missing_catalog",
					assets,
					detail: __("Offline data incomplete. Item catalog is missing or incompatible."),
				}
			);
		}

		if (!pricing_ok) {
			return set_readiness(
				"not_ready",
				__("Offline Not Ready"),
				{
					reason: "pricing_policy_expired",
					assets,
					detail: __(
						"Offline pricing policy expired. Connect online to renew before offline selling."
					),
				}
			);
		}

		if (!stock_ok) {
			return set_readiness(
				"not_ready",
				__("Offline Not Ready"),
				{
					reason: "missing_stock",
					assets,
					detail: __(
						"Offline stock data is missing. Connect online once to load warehouse stock before offline selling."
					),
				}
			);
		}

		if (!assets.shell && !nozom_pos.offline.network?.is_online?.()) {
			return set_readiness(
				"not_ready",
				__("Offline Not Ready"),
				{
					reason: "missing_shell",
					assets,
					detail: __("Offline data incomplete. Application shell cache is missing."),
				}
			);
		}

		const online = nozom_pos.offline.network?.is_online?.();
		if (online) {
			return set_readiness("ready", __("Offline Ready"), {
				assets,
				boot_id: boot.id,
				catalog_verified: true,
				full_offline_ready: true,
			});
		}
		return set_readiness("ready", __("Offline Ready"), {
			assets,
			boot_id: boot.id,
			offline_mode: true,
			full_offline_ready: true,
		});
	}

	async function restore_volatile(controller) {
		const parts = {
			site: frappe.boot?.sitename || window.location?.hostname || "",
			user: frappe.session?.user || "",
			company: controller?.company || controller?.settings?.company || "",
			pos_profile: controller?.pos_profile || controller?.settings?.name || "",
			warehouse: controller?.settings?.warehouse || "",
			currency: controller?.settings?.currency || "",
		};
		await nozom_pos.offline.volatile_stock?.load_from_idb?.(parts);
		await nozom_pos.offline.volatile_finance?.load_from_idb?.(parts);
		return {
			stock: nozom_pos.offline.volatile_stock?._memory?.()?.size || 0,
			finance: nozom_pos.offline.volatile_finance?._memory?.()?.size || 0,
		};
	}

	async function prepare_after_online(controller) {
		const record = await persist_boot_context(controller, { entitlement: { ok: true } });
		try {
			await nozom_pos.offline.pwa?.register?.();
			const reg = await navigator.serviceWorker?.getRegistration?.("/app/");
			if (reg && nozom_pos.offline.pwa?.collect_pos_asset_urls) {
				const worker = reg.active || reg.waiting || reg.installing;
				worker?.postMessage?.({
					type: "NOZOM_POS_CACHE_URLS",
					urls: nozom_pos.offline.pwa.collect_pos_asset_urls(),
					shell_version: "nozom-pos-sw-v2",
				});
			}
		} catch (e) {
			console.warn("NOZOM POS shell cache prepare:", e);
		}
		await evaluate_cold_startup(controller);
		return record;
	}

	async function invalidate_on_logout({ user, pos_profile } = {}) {
		const u = user || frappe.session?.user || "";
		const all = await nozom_pos.offline.db.get_all("config");
		for (const row of all || []) {
			if (row?.type !== "offline_boot") continue;
			if (u && row.user && row.user !== u) continue;
			if (pos_profile && row.pos_profile !== pos_profile) continue;
			await nozom_pos.offline.db.put("config", {
				...row,
				offline_authorization: {
					...(row.offline_authorization || {}),
					entitlement_ok: false,
					revoked_at: now_iso(),
					expires_at: now_iso(),
				},
			});
		}
		set_readiness("not_ready", __("Offline Not Ready"), {
			reason: "auth_required",
			detail: __("Authorization verification required"),
		});
	}

	return {
		SCHEMA,
		DEFAULT_VALIDITY_HOURS,
		boot_id,
		persist_boot_context,
		load_boot_context,
		authorization_still_valid,
		evaluate_cold_startup,
		restore_volatile,
		prepare_after_online,
		invalidate_on_logout,
		request_persistent_storage,
		set_readiness,
		get_readiness,
	};
})();

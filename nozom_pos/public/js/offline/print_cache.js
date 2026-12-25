frappe.provide("nozom_pos.offline");

/**
 * Local-first print package cache (IndexedDB).
 * Scope: site + user + company + pos_profile + invoice_doctype + language.
 * AR/EN are independent — no cross-language fallback.
 * Readiness is always scoped (no global readiness authority).
 * Stage 47: exact scope validation, fix error-array checks, no offline prepare RPC.
 */
nozom_pos.offline.print_cache = (() => {
	const STORE = "print_packages";
	const META_PREFIX = "print_readiness:";
	const LANGS = ["en", "ar"];
	const SCOPE_FIELDS = ["site", "user", "company", "pos_profile", "invoice_doctype", "language"];

	function db() {
		return nozom_pos.offline.db;
	}

	function normalize_lang(lang) {
		const l = cstr(lang || "en").toLowerCase();
		if (l.startsWith("ar")) return "ar";
		return "en";
	}

	function normalize_scope(scope = {}) {
		return {
			site: cstr(scope.site || "").trim(),
			user: cstr(scope.user || "").trim(),
			company: cstr(scope.company || "").trim(),
			pos_profile: cstr(scope.pos_profile || "").trim(),
			invoice_doctype: cstr(scope.invoice_doctype || "POS Invoice").trim() || "POS Invoice",
			language: normalize_lang(scope.language),
		};
	}

	function scope_key(scope = {}) {
		const s = normalize_scope(scope);
		return SCOPE_FIELDS.map((k) => s[k]).join("|");
	}

	function scope_complete(scope) {
		const s = normalize_scope(scope);
		return Boolean(
			s.site && s.user && s.user !== "Guest" && s.company && s.pos_profile && s.invoice_doctype && s.language
		);
	}

	function scopes_equal(a, b) {
		const na = normalize_scope(a);
		const nb = normalize_scope(b);
		return SCOPE_FIELDS.every((k) => na[k] === nb[k]);
	}

	function validate_package(pkg, expected_scope = null) {
		if (!pkg || typeof pkg !== "object") return { ok: false, reason: "missing" };
		if (!pkg.scope || !pkg.receipt || !pkg.kitchen || !pkg.prepared) {
			return { ok: false, reason: "incomplete" };
		}
		if (!scope_complete(pkg.scope)) {
			return { ok: false, reason: "incomplete_scope" };
		}
		if (expected_scope && !scopes_equal(pkg.scope, expected_scope)) {
			return { ok: false, reason: "scope_mismatch" };
		}
		if (!pkg.receipt.html) {
			return { ok: false, reason: "missing_templates" };
		}
		if (!pkg.receipt.revision || !pkg.kitchen.revision) {
			return { ok: false, reason: "missing_revision" };
		}
		if (!pkg.package_revision) {
			return { ok: false, reason: "missing_package_revision" };
		}
		if (pkg.compatibility && pkg.compatibility.ok === false) {
			return {
				ok: false,
				reason: pkg.compatibility.error_code || "OFFLINE_PRINT_FORMAT_UNSUPPORTED",
				error_code: pkg.compatibility.error_code || "OFFLINE_PRINT_FORMAT_UNSUPPORTED",
			};
		}
		if (Array.isArray(pkg.asset_errors) && pkg.asset_errors.length) {
			return {
				ok: false,
				reason: "PRINT_ASSET_ERROR",
				error_code: "PRINT_ASSET_ERROR",
				asset_errors: pkg.asset_errors,
			};
		}
		return { ok: true };
	}

	function role_errors(errors, role) {
		const list = Array.isArray(errors) ? errors : [];
		return list.filter((e) => String(e || "").startsWith(role));
	}

	async function get_package(scope) {
		const expected = normalize_scope(scope);
		if (!scope_complete(expected)) return null;
		const id = scope_key(expected);
		const row = await db().get(STORE, id);
		const pkg = row?.package || null;
		if (!pkg) return null;
		const check = validate_package(pkg, expected);
		if (!check.ok) return null;
		return pkg;
	}

	async function put_package(pkg, { skip_render_check = false, expected_scope = null } = {}) {
		const expected = normalize_scope(expected_scope || pkg.scope);
		const check = validate_package(pkg, expected);
		if (!check.ok) {
			const err = new Error(check.reason || "Invalid print package");
			err.nozom_code = check.error_code || "INVALID_PRINT_PACKAGE";
			throw err;
		}
		// Enforce exact normalized scope on store.
		pkg.scope = expected;

		let render_check = { ok: true, errors: [], receipt: true, kitchen: true };
		if (!skip_render_check && nozom_pos.offline.print_engine?.validate_render) {
			render_check = nozom_pos.offline.print_engine.validate_render(pkg);
			if (!render_check.ok) {
				const err = new Error(
					"Print package failed render readiness: " + (render_check.errors || []).join(", ")
				);
				err.nozom_code = "PRINT_PACKAGE_NOT_READY";
				err.details = render_check;
				throw err;
			}
		}

		const id = scope_key(expected);
		const record = {
			id,
			package: pkg,
			package_id: pkg.package_id,
			package_revision: pkg.package_revision || "",
			receipt_revision: pkg.receipt.revision,
			kitchen_revision: pkg.kitchen.revision,
			scope: expected,
			render_validated: Boolean(render_check.ok),
			updated_at: new Date().toISOString(),
		};
		await db().put(STORE, record);
		// Scoped readiness only — never a global authority.
		await db().put("meta", {
			id: META_PREFIX + id,
			scope_id: id,
			scope: expected,
			ready: true,
			compatibility_ok: true,
			render_validated: Boolean(render_check.ok),
			receipt_ready: true,
			kitchen_ready: Boolean(pkg.kitchen_ready !== false && pkg.kitchen?.html),
			updated_at: record.updated_at,
			package_id: pkg.package_id,
			package_revision: pkg.package_revision || "",
		});
		return record;
	}

	async function get_readiness(scope = null) {
		try {
			if (!scope || !scope_complete(scope)) {
				return {
					ready: false,
					reason: "scope_required",
					receipt_ready: false,
					kitchen_ready: false,
				};
			}
			const expected = normalize_scope(scope);
			const pkg = await get_package(expected);
			if (!pkg) {
				return {
					ready: false,
					reason: "missing_package",
					receipt_ready: false,
					kitchen_ready: false,
					scope: expected,
				};
			}
			const check = validate_package(pkg, expected);
			if (!check.ok) {
				return {
					ready: false,
					reason: check.reason,
					error_code: check.error_code,
					receipt_ready: false,
					kitchen_ready: false,
					scope: expected,
				};
			}

			if (nozom_pos.offline.print_engine?.validate_render) {
				const vr = nozom_pos.offline.print_engine.validate_render(pkg);
				const errors = Array.isArray(vr.errors) ? vr.errors : [];
				const receipt_errs = role_errors(errors, "receipt");
				const kitchen_errs = role_errors(errors, "kitchen");
				const receipt_ready = Boolean(vr.receipt) && receipt_errs.length === 0;
				const kitchen_ready = Boolean(vr.kitchen) && kitchen_errs.length === 0 && Boolean(pkg.kitchen?.html);
				if (!receipt_ready) {
					return {
						ready: false,
						reason: "render_validation_failed",
						error_code: "PRINT_PACKAGE_NOT_READY",
						errors,
						receipt_ready,
						kitchen_ready,
						scope: expected,
					};
				}
				return {
					ready: true,
					receipt_ready,
					kitchen_ready,
					render_validated: true,
					package_id: pkg.package_id,
					package_revision: pkg.package_revision,
					receipt_revision: pkg.receipt.revision,
					kitchen_revision: pkg.kitchen.revision,
					printing_method: pkg.settings?.nozom_printing_method,
					independent_of_finance: true,
					scope: expected,
				};
			}

			return {
				ready: true,
				receipt_ready: true,
				kitchen_ready: true,
				package_id: pkg.package_id,
				package_revision: pkg.package_revision,
				receipt_revision: pkg.receipt.revision,
				kitchen_revision: pkg.kitchen.revision,
				printing_method: pkg.settings?.nozom_printing_method,
				independent_of_finance: true,
				scope: expected,
			};
		} catch (e) {
			return { ready: false, reason: String(e.message || e), receipt_ready: false, kitchen_ready: false };
		}
	}

	async function clear_scope(scope) {
		const expected = normalize_scope(scope);
		const id = scope_key(expected);
		await db().remove(STORE, id);
		try {
			await db().remove("meta", META_PREFIX + id);
		} catch (e) {
			/* ignore */
		}
	}

	function is_auth_error(e) {
		const msg = String(e?.message || e || "").toLowerCase();
		const code = String(e?.nozom_code || e?.httpStatus || e?.status || "");
		return (
			code === "403" ||
			code === "401" ||
			msg.includes("not permitted") ||
			msg.includes("authentication") ||
			msg.includes("permission") ||
			msg.includes("guest")
		);
	}

	function client_scope_from_controller(controller) {
		return normalize_scope({
			site: frappe.boot?.sitename || window.location?.hostname || "",
			user: frappe.session?.user || "",
			company: controller?.company || controller?.frm?.doc?.company || "",
			pos_profile: controller?.pos_profile || "",
			invoice_doctype:
				controller?.frm?.doctype || controller?.invoice_doctype || "POS Invoice",
			language: frappe.boot?.lang || "en",
		});
	}

	/**
	 * Fetch + cache AR+EN. On transient failure, preserve last-known-good for that scope.
	 * On unauthorized, invalidate only the affected scopes (not unrelated IDB).
	 * Never issues prepare RPC while offline.
	 */
	async function refresh(controller, { force = false, languages = LANGS } = {}) {
		const active = client_scope_from_controller(controller);
		if (!scope_complete(active)) {
			return { ok: false, reason: "missing_authorized_scope", preserved: false };
		}

		const base_scope = {
			site: active.site,
			user: active.user,
			company: active.company,
			pos_profile: active.pos_profile,
			invoice_doctype: active.invoice_doctype,
		};

		const existing_en = await get_package({ ...base_scope, language: "en" });
		const existing_ar = await get_package({ ...base_scope, language: "ar" });
		const existing_active = await get_package(active);

		const online = Boolean(nozom_pos.offline.network?.is_online?.());

		try {
			if (!online) {
				// No offline prepare RPC. Return scoped cache only — no EN↔AR fallback.
				if (existing_active && validate_package(existing_active, active).ok) {
					return {
						ok: true,
						offline: true,
						package: existing_active,
						packages: { en: existing_en, ar: existing_ar },
					};
				}
				return {
					ok: false,
					offline: true,
					reason: "missing_package",
					preserved: false,
					package: null,
				};
			}

			if (!force && existing_en && existing_ar) {
				const probe = existing_en;
				const r = await (nozom_pos.offline.request
					? nozom_pos.offline.request.call({
							method: "nozom_pos.api.print_prepare.check_print_revisions",
							args: {
								pos_profile: active.pos_profile,
								receipt_revision: probe.receipt.revision,
								kitchen_revision: probe.kitchen.revision,
								package_revision: probe.package_revision || "",
								language: "en",
								invoice_doctype: active.invoice_doctype,
							},
							timeout_ms: 8000,
							timeout_label: "print_rev",
					  })
					: frappe.call({
							method: "nozom_pos.api.print_prepare.check_print_revisions",
							args: {
								pos_profile: active.pos_profile,
								receipt_revision: probe.receipt.revision,
								kitchen_revision: probe.kitchen.revision,
								package_revision: probe.package_revision || "",
								language: "en",
								invoice_doctype: active.invoice_doctype,
							},
					  }));
				const msg = r.message || r;
				if (msg?.ok && msg.changed === false) {
					// Also verify AR revision independently when present.
					const ar_probe = existing_ar;
					const r2 = await (nozom_pos.offline.request
						? nozom_pos.offline.request.call({
								method: "nozom_pos.api.print_prepare.check_print_revisions",
								args: {
									pos_profile: active.pos_profile,
									receipt_revision: ar_probe.receipt.revision,
									kitchen_revision: ar_probe.kitchen.revision,
									package_revision: ar_probe.package_revision || "",
									language: "ar",
									invoice_doctype: active.invoice_doctype,
								},
								timeout_ms: 8000,
								timeout_label: "print_rev_ar",
						  })
						: frappe.call({
								method: "nozom_pos.api.print_prepare.check_print_revisions",
								args: {
									pos_profile: active.pos_profile,
									receipt_revision: ar_probe.receipt.revision,
									kitchen_revision: ar_probe.kitchen.revision,
									package_revision: ar_probe.package_revision || "",
									language: "ar",
									invoice_doctype: active.invoice_doctype,
								},
						  }));
					const msg2 = r2.message || r2;
					if (msg2?.ok && msg2.changed === false) {
						return {
							ok: true,
							unchanged: true,
							package: existing_active || (active.language === "ar" ? existing_ar : existing_en),
							packages: { en: existing_en, ar: existing_ar },
						};
					}
				}
			}

			const r = await (nozom_pos.offline.request
				? nozom_pos.offline.request.call({
						method: "nozom_pos.api.print_prepare.prepare_print_packages",
						args: {
							pos_profile: active.pos_profile,
							invoice_doctype: active.invoice_doctype,
						},
						timeout_ms: 30000,
						timeout_label: "print_prepare",
				  })
				: frappe.call({
						method: "nozom_pos.api.print_prepare.prepare_print_packages",
						args: {
							pos_profile: active.pos_profile,
							invoice_doctype: active.invoice_doctype,
						},
				  }));
			const payload = r.message || r;
			if (!payload?.ok || !payload.packages) {
				throw new Error(payload?.message || "Print package preparation failed");
			}

			const stored = {};
			for (const lang of languages) {
				const pkg = payload.packages[lang];
				if (!pkg) continue;
				const server_scope = normalize_scope(pkg.scope || {});
				const expected = normalize_scope({ ...base_scope, language: lang });
				// Reject incomplete / mismatched server scope — do not invent keys.
				if (!scope_complete(server_scope)) {
					throw new Error("incomplete_server_scope");
				}
				if (
					server_scope.site !== expected.site ||
					server_scope.user !== expected.user ||
					server_scope.company !== expected.company ||
					server_scope.pos_profile !== expected.pos_profile ||
					server_scope.invoice_doctype !== expected.invoice_doctype ||
					server_scope.language !== expected.language
				) {
					throw new Error("server_scope_mismatch");
				}
				pkg.scope = expected;
				await put_package(pkg, { expected_scope: expected });
				stored[lang] = pkg;
			}

			const active_pkg = stored[active.language] || null;
			return {
				ok: true,
				package: active_pkg,
				packages: stored,
				refreshed: true,
			};
		} catch (e) {
			if (is_auth_error(e)) {
				for (const lang of LANGS) {
					try {
						await clear_scope({ ...base_scope, language: lang });
					} catch (ignore) {
						/* ignore */
					}
				}
				return { ok: false, reason: "unauthorized", preserved: false, invalidated: true };
			}
			// Transient failure: preserve valid scoped packages only.
			if (existing_active && validate_package(existing_active, active).ok) {
				return {
					ok: true,
					package: existing_active,
					packages: { en: existing_en, ar: existing_ar },
					preserved: true,
					refresh_error: String(e.message || e),
				};
			}
			return { ok: false, reason: String(e.message || e), preserved: false };
		}
	}

	async function on_reconnect(controller) {
		if (!nozom_pos.offline.network?.is_online?.()) {
			return { ok: false, reason: "offline" };
		}
		return refresh(controller, { force: false });
	}

	return {
		STORE,
		LANGS,
		SCOPE_FIELDS,
		scope_key,
		normalize_lang,
		normalize_scope,
		scope_complete,
		scopes_equal,
		validate_package,
		get_package,
		put_package,
		get_readiness,
		clear_scope,
		refresh,
		on_reconnect,
		client_scope_from_controller,
	};
})();

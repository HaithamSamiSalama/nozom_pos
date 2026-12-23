erpnext.PointOfSale.Controller = class {
	constructor(wrapper) {
		this.wrapper = $(wrapper).find(".layout-main-section");
		this.page = wrapper.page;

		this.check_opening_entry();
	}

	fetch_opening_entry() {
		return frappe.call("erpnext.selling.page.point_of_sale.point_of_sale.check_opening_entry", {
			user: frappe.session.user,
		});
	}

	async load_cached_opening_entry() {
		const boot = window.nozom_pos?.offline?.boot;
		const catalog = window.nozom_pos?.offline?.catalog;
		if (!boot && !catalog) return null;
		try {
			const configs = (await nozom_pos.offline.db?.get_all?.("config")) || [];
			const user = frappe.session.user;
			const boot_rec =
				configs.find(
					(r) =>
						r?.type === "offline_boot" &&
						r.user === user &&
						r.offline_authorization?.entitlement_ok !== false &&
						boot?.authorization_still_valid?.(r)
				) || null;
			if (boot_rec?.pos_opening) {
				return {
					name: boot_rec.pos_opening,
					company: boot_rec.company,
					pos_profile: boot_rec.pos_profile,
					period_start_date: boot_rec.prepared_at || null,
					_from_offline_boot: true,
				};
			}
			const pos_configs = configs.filter((r) => r?.type === "pos_config" && r.user === user);
			const cfg = pos_configs.sort((a, b) => String(b.cached_at || "").localeCompare(String(a.cached_at || "")))[0];
			if (cfg?.pos_opening) {
				return {
					name: cfg.pos_opening,
					company: cfg.company,
					pos_profile: cfg.pos_profile,
					period_start_date: cfg.cached_at || null,
					_from_offline_boot: true,
				};
			}
		} catch (e) {
			console.warn("NOZOM POS cached opening load failed:", e);
		}
		return null;
	}

	check_opening_entry() {
		const offline = window.nozom_pos?.offline?.network && !nozom_pos.offline.network.is_online();
		const start_from_cache = async () => {
			const cached = await this.load_cached_opening_entry();
			if (cached) {
				this.prepare_app_defaults(cached);
				return;
			}
			frappe.msgprint({
				title: __("Offline data incomplete"),
				indicator: "orange",
				message: __(
					"Offline data incomplete. Open POS online once to prepare."
				),
			});
		};

		if (offline) {
			start_from_cache();
			return;
		}

		this.fetch_opening_entry()
			.then((r) => {
				if (r.message?.length) {
					this.prepare_app_defaults(r.message[0]);
				} else {
					this.create_opening_voucher();
				}
			})
			.catch(async (e) => {
				console.warn("NOZOM POS opening entry fetch failed; trying offline boot", e);
				nozom_pos.offline?.network?.mark_unreachable?.({ reason: "opening_fetch" });
				await start_from_cache();
			});
	}

	create_opening_voucher() {
		if (window.nozom_pos?.close_period?.open_period_popup) {
			nozom_pos.close_period.open_period_popup(this, {
				company: frappe.defaults.get_default("company"),
				pos_profile: this.pos_profile,
			});
			return;
		}
		frappe.msgprint(__("Opening Period UI is unavailable."));
	}

	async prepare_app_defaults(data) {
		this.teardown_listener_for_pos_closing();
		this.unlock_closed_pos_workspace();
		this.nozom_period_closed = false;
		this.nozom_close_in_progress = false;
		this.nozom_last_closing = null;

		this.pos_opening = data.name;
		this.company = data.company;
		this.pos_profile = data.pos_profile;
		this.pos_opening_time = data.period_start_date;
		this.item_stock_map = {};
		this.settings = {};

		const offline =
			Boolean(data?._from_offline_boot) ||
			(window.nozom_pos?.offline?.network && !nozom_pos.offline.network.is_online());

		if (offline) {
			await this.prepare_app_defaults_offline(data);
			return;
		}

		frappe.db.get_value("Stock Settings", undefined, "allow_negative_stock").then(({ message }) => {
			this.allow_negative_stock = flt(message.allow_negative_stock) || false;
		});

		// Stage 02: profile/opening resolver — never temporarily rewrite POS Settings.
		let invoice_doctype = "POS Invoice";
		try {
			const mode_res = await frappe.call({
				method: "nozom_core.commerce.runtime.get_effective_invoice_mode",
				args: {
					pos_profile: this.pos_profile,
					pos_opening_entry: this.pos_opening || this.pos_opening_entry || null,
				},
			});
			invoice_doctype =
				mode_res?.message?.frm_doctype ||
				mode_res?.message?.mode ||
				invoice_doctype;
		} catch (e) {
			console.error("NOZOM commerce invoice mode resolve failed", e);
			throw e;
		}

		frappe.call({
			method: "erpnext.selling.page.point_of_sale.point_of_sale.get_pos_profile_data",
			args: { pos_profile: this.pos_profile },
			callback: (res) => {
				const profile = res.message;
				Object.assign(this.settings, profile);
				// POS Profile child rows: use Customer Group link, never child-table row.name.
				this.settings.customer_groups = (profile.customer_groups || [])
					.map((group) => group.customer_group || group.name)
					.filter(Boolean);
				this.settings.frm_doctype = invoice_doctype;
				this.make_app();
			},
			error: async () => {
				nozom_pos.offline?.network?.mark_unreachable?.({ reason: "pos_profile_fetch" });
				await this.prepare_app_defaults_offline(data);
			},
		});

		this.fetch_invoice_fields();
		this.setup_listener_for_pos_closing();
		//this.check_outdated_pos_opening_entry();
	}

	async prepare_app_defaults_offline(data) {
		const config =
			(await nozom_pos.offline?.catalog?.get_pos_config?.(this.pos_profile)) || {};
		const boot =
			(await nozom_pos.offline?.boot?.load_boot_context?.({
				pos_profile: this.pos_profile,
				company: this.company,
				user: frappe.session.user,
			})) || {};
		const settings = config.settings || {};
		Object.assign(this.settings, settings);
		this.settings.warehouse = settings.warehouse || boot.warehouse || config.warehouse || "";
		this.settings.selling_price_list =
			settings.selling_price_list || boot.selling_price_list || config.price_list || "";
		this.settings.currency = settings.currency || boot.currency || "";
		this.settings.customer = settings.customer || boot.default_customer || "";
		this.settings.payments = settings.payments || boot.payment_methods || [];
		this.settings.frm_doctype =
			settings.frm_doctype || boot.frm_doctype || "POS Invoice";
		this.settings.customer_groups = (settings.customer_groups || [])
			.map((group) => group.customer_group || group.name || group)
			.filter(Boolean);
		this.allow_negative_stock = Boolean(settings.allow_negative_stock);
		this.make_app();
		this.setup_listener_for_pos_closing();
	}

	async fetch_invoice_fields() {
		this.settings.invoice_fields = new Array();
		const pos_settings = await frappe.db.get_doc("POS Settings", undefined);
		pos_settings.invoice_fields.forEach((field) => {
			this.settings.invoice_fields.push({
				fieldname: field.fieldname,
				label: field.label,
				fieldtype: field.fieldtype,
				reqd: field.reqd,
				options: field.options,
				default_value: field.default_value,
				read_only: field.read_only,
			});
		});
	}

	teardown_listener_for_pos_closing() {
		if (this._poe_event && this._poe_handler) {
			try {
				frappe.realtime.off(this._poe_event, this._poe_handler);
			} catch (e) {
				/* ignore */
			}
		}
		this._poe_event = null;
		this._poe_handler = null;
	}

	/**
	 * ERPNext POS Closing Entry.on_submit publishes realtime `poe_{opening}`.
	 * Stock ERPNext freezes the page and asks for refresh ("POS Closed...").
	 * For NOZOM-managed closes we suppress that and keep the post-close dialog.
	 */
	setup_listener_for_pos_closing() {
		this.teardown_listener_for_pos_closing();
		if (!this.pos_opening) return;

		this._poe_event = `poe_${this.pos_opening}`;
		this._poe_handler = (data) => {
			const route = frappe.get_route_str();
			if (!data || route !== "point-of-sale") return;

			if (data.operation === "Closed") {
				if (this.nozom_close_in_progress || this.nozom_period_closed) {
					this.lock_closed_pos_workspace();
					try {
						frappe.hide_msgprint?.();
					} catch (e) {
						/* ignore */
					}
					try {
						frappe.dom.unfreeze();
					} catch (e) {
						/* ignore */
					}
					return;
				}
			}

			frappe.dom.freeze();
			const title =
				data.operation === "Closed" ? __("POS Closed") : __("POS Opening Entry Cancelled");
			const msg =
				data.operation === "Closed"
					? __("POS has been closed at {0}. Please refresh the page.", [
							frappe.datetime.str_to_user(data.doc?.creation || data.doc?.modified).bold(),
					  ])
					: __("POS Opening Entry has been cancelled. Please refresh the page.");
			frappe.msgprint({
				title: title,
				indicator: "orange",
				message: msg,
				primary_action_label: __("Refresh"),
				primary_action: {
					action() {
						window.location.reload();
					},
				},
			});
		};
		frappe.realtime.on(this._poe_event, this._poe_handler);
	}

	begin_nozom_close() {
		this.nozom_close_in_progress = true;
	}

	complete_nozom_close(closing_payload = {}) {
		this.nozom_close_in_progress = false;
		this.nozom_period_closed = true;
		this.nozom_last_closing = closing_payload;
		this.lock_closed_pos_workspace();
		try {
			frappe.hide_msgprint?.();
		} catch (e) {
			/* ignore */
		}
	}

	fail_nozom_close() {
		this.nozom_close_in_progress = false;
	}

	lock_closed_pos_workspace() {
		const $app = this.wrapper?.find?.(".point-of-sale-app");
		if ($app?.length) {
			$app.addClass("nozom-pos-period-locked");
			$app.attr("aria-disabled", "true");
		}
		this.wrapper?.addClass?.("nozom-pos-period-locked-host");
		try {
			this.cart?.toggle_checkout_btn?.(false);
			this.item_selector?.toggle_component?.(false);
			this.item_details?.toggle_component?.(false);
			this.payment?.toggle_component?.(false);
		} catch (e) {
			/* ignore */
		}
	}

	unlock_closed_pos_workspace() {
		const $app = this.wrapper?.find?.(".point-of-sale-app");
		if ($app?.length) {
			$app.removeClass("nozom-pos-period-locked");
			$app.removeAttr("aria-disabled");
		}
		this.wrapper?.removeClass?.("nozom-pos-period-locked-host");
	}

	//check_outdated_pos_opening_entry() {
	// if (frappe.datetime.get_day_diff(frappe.datetime.get_today(), this.pos_opening_time.slice(0, 10))) {
	// 	frappe.msgprint({
	// 		title: __("Outdated POS Opening Entry"),
	// 		message: __(
	// 			"The current POS opening entry is outdated. Please close it and create a new one."
	// 		),
	// 		indicator: "yellow",
	// 	});
	// }
	//}

	set_opening_entry_status() {
		this.page.set_title_sub(
			`<span class="indicator orange">
				<a class="text-muted" href="#Form/POS%20Opening%20Entry/${this.pos_opening}">
					Opened at ${frappe.datetime.str_to_user(this.pos_opening_time)}
				</a>
			</span>`
		);
	}

	make_app() {
		const opening = this.pos_opening;

		if (this._nozom_app_opening === opening && this._nozom_app_init) {
			return this._nozom_app_init;
		}

		this._nozom_app_opening = opening;

		this._nozom_app_init = Promise.resolve().then(async () => {
			this.prepare_dom();
			this.prepare_components();
			this.prepare_menu();
			this.prepare_btns();
			this.init_offline_layer();

			await this.make_new_invoice();
			await this.maybe_restore_local_cart();
			await this.recover_unresolved_checkouts({ reason: "pos_init" });
			await nozom_pos.i18n?.boot_on_pos?.();
			nozom_pos.keyboard_cashier?.mount?.(this);

			this.prepare_btns();

			if (this.frm?.doc) {
				nozom_pos.i18n?.refresh_pos_ui?.();
			}

			return this;
		});

		this._nozom_app_init.catch((error) => {
			console.error("NOZOM POS initialization failed:", error);
		});

		return this._nozom_app_init;
	}

	prepare_dom() {
		if (this.$components_wrapper?.[0]?.isConnected) {
			this.$components_wrapper.empty();
			return;
		}

		this.$components_wrapper = $('<div class="point-of-sale-app"></div>');
		this.$components_wrapper.appendTo(this.wrapper);
	}

	init_offline_layer() {
		if (!window.nozom_pos?.offline?.init) return;

		nozom_pos.offline
			.init({
				wrapper: this.wrapper,
				page: this.page,
				pos_profile: this.pos_profile,
				company: this.company,
				pos_opening: this.pos_opening,
				settings: this.settings,
				price_list: this.settings?.selling_price_list,
			})
			.then(async () => {
				if (!nozom_pos.offline.preload) return;
				const online = nozom_pos.offline.network?.is_online?.();
				if (online) {
					try {
						await nozom_pos.offline.payment_modes?.refresh_from_server?.(this, {
							sync_frm: true,
						});
					} catch (e) {
						console.warn("NOZOM POS payment modes boot refresh failed:", e);
					}
				}
				try {
					// Online preparation OR cold offline restore from authorized cache.
					await nozom_pos.offline.preload.preload_all(this);
				} catch (e) {
					console.warn("NOZOM POS preload failed:", e);
				}
			})
			.catch((e) => console.warn("NOZOM POS offline init failed:", e));

		$(window).off("beforeunload.nozom_pos_cart").on("beforeunload.nozom_pos_cart", () => {
			if (!window.nozom_pos?.offline?.cart || !this.frm?.doc) return;
			if (this._restoring_local_cart) return;
			nozom_pos.offline.cart.flush_sync(this.frm, this.get_cart_persist_ctx());
		});
	}

	get_cart_persist_ctx() {
		const doc = this.frm?.doc || {};
		return {
			pos_profile: this.pos_profile,
			company: this.company,
			pos_opening: this.pos_opening,
			user: frappe.session.user,
			settings: this.settings,
			local_uuid: cstr(doc._nozom_local_uuid || doc.nozom_local_uuid || "").trim() || null,
			idempotency_key: cstr(doc.nozom_idempotency_key || "").trim() || null,
		};
	}

	bump_cart_revision() {
		if (!this.frm?.doc) return 0;
		this.frm.doc._nozom_cart_revision = cint(this.frm.doc._nozom_cart_revision) + 1;
		return this.frm.doc._nozom_cart_revision;
	}

	/**
	 * Stage 55/58 — mint durable checkout identity before any committing request.
	 */
	async ensure_checkout_identity() {
		const identity = window.nozom_pos?.offline?.checkout_identity;
		if (!identity?.ensure_for_checkout) {
			return null;
		}
		nozom_pos.offline.totals?.prepare_for_online_save?.(this.frm);
		const record = await identity.ensure_for_checkout(this.frm, this.get_cart_persist_ctx());
		identity.assert_may_commit?.(record);
		return record;
	}

	/**
	 * Stage 58 — reconcile unresolved checkout identities after init / reconnect / reload.
	 */
	async recover_unresolved_checkouts({ reason = "" } = {}) {
		const identity = window.nozom_pos?.offline?.checkout_identity;
		if (!identity?.run_recovery) return null;
		const scope = {
			...this.get_cart_persist_ctx(),
			site: frappe.boot?.sitename || window.location?.hostname || "",
		};
		try {
			const result = await identity.run_recovery(scope, { controller: this });
			const pending = cint(result?.pending_unresolved) || (result?.unresolved || []).length;
			if (pending && window.nozom_pos?.offline?.status_ui) {
				nozom_pos.offline.status_ui.update({
					unresolved_checkouts: pending,
					message:
						pending > 0
							? __("Verifying {0} unresolved checkout(s)…", [pending])
							: "",
				});
			}
			if (result?.results?.some((r) => r.status === "CONFIRMED_SERVER")) {
				(nozom_pos.notify || frappe.show_alert)({
					indicator: "green",
					message: __("A previous checkout was confirmed on the server."),
				});
			}
			if (reason && result?.pending_unresolved) {
				console.info("NOZOM POS checkout recovery", reason, result);
			}
			return result;
		} catch (e) {
			console.warn("NOZOM POS checkout recovery failed:", e);
			return { ok: false, error: e };
		}
	}

	async reconcile_duplicate_identity_error(err) {
		const identity = window.nozom_pos?.offline?.checkout_identity;
		const key = cstr(this.frm?.doc?.nozom_idempotency_key || "").trim();
		const local_uuid = cstr(
			this.frm?.doc?._nozom_local_uuid || this.frm?.doc?.nozom_local_uuid || ""
		).trim();
		if (!identity || !key || !local_uuid) return null;
		const title = cstr(err?.title || err?.exc_type || err?.message || "");
		const is_dup =
			/DuplicateEntryError|NOZOM_CHECKOUT_IDENTITY_EXISTS|already exists for this checkout identity/i.test(
				title
			) || /DuplicateEntryError/i.test(cstr(err?.exc_type || ""));
		if (!is_dup) return null;
		try {
			const record = await identity.load(local_uuid);
			const hit = await identity.lookup_server(key);
			const result = identity.reconcile_server_hit(record, hit);
			if (result?.ok && result.status === "CONFIRMED_SERVER") {
				await identity.mark_confirmed_server(local_uuid, {
					doctype: result.doctype,
					name: result.name,
				});
				return result;
			}
			return result;
		} catch (e) {
			return { ok: false, error: e, fail_closed: true };
		}
	}

	schedule_cart_persist() {
		if (!window.nozom_pos?.offline?.cart || !this.frm?.doc) return;
		if (this._restoring_local_cart) return;

		this.bump_cart_revision();
		clearTimeout(this._cart_persist_timer);
		this._cart_persist_timer = setTimeout(() => {
			this.persist_local_cart();
		}, 350);
	}

	async persist_local_cart() {
		if (!window.nozom_pos?.offline?.cart || !this.frm?.doc) return;
		if (this._restoring_local_cart) return;

		try {
			const snapshot = await nozom_pos.offline.cart.save(this.frm, this.get_cart_persist_ctx());
			if (window.nozom_pos?.offline?.status_ui) {
				nozom_pos.offline.status_ui.update({
					cart_saved: Boolean(snapshot?.items?.length || snapshot?.customer),
				});
			}
		} catch (e) {
			console.warn("NOZOM POS cart persist failed:", e);
		}
	}

	async clear_local_cart() {
		if (!window.nozom_pos?.offline?.cart) return;
		try {
			await nozom_pos.offline.cart.clear(this.get_cart_persist_ctx());
			if (window.nozom_pos?.offline?.status_ui) {
				nozom_pos.offline.status_ui.update({ cart_saved: false });
			}
		} catch (e) {
			console.warn("NOZOM POS cart clear failed:", e);
		}
	}

	async maybe_restore_local_cart() {
		if (!window.nozom_pos?.offline?.cart || this._cart_restore_checked) return;
		this._cart_restore_checked = true;

		let snapshot = null;
		try {
			snapshot = await nozom_pos.offline.cart.load(this.get_cart_persist_ctx());
		} catch (e) {
			console.warn("NOZOM POS cart load failed:", e);
			return;
		}

		if (!nozom_pos.offline.cart.has_content(snapshot)) {
			await this.clear_local_cart();
			return;
		}
		if (this.frm?.doc?.items?.length) return;

		const item_count = snapshot.items?.length || 0;
		if (!item_count) {
			await this.clear_local_cart();
			return;
		}

		const customer_label = snapshot.customer_name || snapshot.customer || __("No customer");

		const ar = String(
			nozom_pos.i18n?.get?.() ||
			frappe.boot?.lang || "en"
		).toLowerCase().startsWith("ar");

		const esc = frappe.utils.escape_html;

		const choice = await new Promise((resolve) => {
			let decision = null;
			let settled = false;

			const dialog = new frappe.ui.Dialog({
				title: ar
					? "استعادة السلة السابقة"
					: "Restore Previous Cart",
				size: "small",
				static: true,
				fields: [{
					fieldtype: "HTML",
					fieldname: "recovery_html",
				}],
			});

			dialog.$wrapper.addClass(
				"nozom-cart-recovery-dialog"
			);

			dialog.fields_dict.recovery_html.$wrapper.html(`
				<div class="nozom-cart-recovery-content">

					<div class="nozom-cart-recovery-icon">
						<svg width="36" height="36"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="1.8"
							stroke-linecap="round"
							stroke-linejoin="round">
							<path d="M3 3h2l3 12h11l3-8H6"/>
							<circle cx="9" cy="20" r="1"/>
							<circle cx="18" cy="20" r="1"/>
						</svg>
					</div>

					<div class="nozom-cart-recovery-title">
						${ar
							? "تم العثور على سلة سابقة"
							: "Previous Cart Found"}
					</div>

					<div class="nozom-cart-recovery-description">
						${ar
							? "لديك عملية بيع سابقة لم يتم إكمالها."
							: "You have an unfinished sale."}
					</div>

					<div class="nozom-cart-recovery-details">

						<div class="nozom-cart-recovery-row">
							<span>${ar ? "العميل" : "Customer"}</span>
							<strong>${esc(String(customer_label))}</strong>
						</div>

						<div class="nozom-cart-recovery-row">
							<span>${ar ? "عدد الأصناف" : "Items"}</span>
							<strong>${item_count}</strong>
						</div>

					</div>

					<button type="button"
						class="nozom-cart-recovery-restore">
						${ar
							? "استعادة السلة السابقة"
							: "Restore Previous Cart"}
					</button>

					<button type="button"
						class="nozom-cart-recovery-new">
						${ar
							? "بدء عملية بيع جديدة"
							: "Start New Sale"}
					</button>

					<div class="nozom-cart-recovery-note">
						${ar
							? "بدء عملية بيع جديدة يستبعد محتويات السلة السابقة."
							: "Starting a new sale discards the previous cart contents."}
					</div>

				</div>
			`);

			const choose = (value) => {
				if (settled) return;

				settled = true;
				decision = value;

				dialog.$wrapper
					.find(".nozom-cart-recovery-content button")
					.prop("disabled", true);

				dialog.hide();
			};

			dialog.$wrapper.find(
				".nozom-cart-recovery-restore"
			).on("click", () => choose("restore"));

			dialog.$wrapper.find(
				".nozom-cart-recovery-new"
			).on("click", () => choose("discard"));

			dialog.$wrapper.one(
				"hidden.bs.modal",
				() => {
					resolve(decision);
				}
			);

			dialog.show();
		});

		if (choice === "restore") {
			await this.restore_local_cart(snapshot);
		} else if (choice === "discard") {
			await this.clear_local_cart();
		}
	}

	async restore_local_cart(snapshot) {
		if (!snapshot || !this.frm) return;

		this._restoring_local_cart = true;
		frappe.dom.freeze(__("Restoring cart..."));

		try {
			if (snapshot.customer) {
				await this.frm.set_value("customer", snapshot.customer);
				if (this.cart?.fetch_customer_details) {
					await this.cart.fetch_customer_details(snapshot.customer);
					const preferred =
						snapshot._selected_address ||
						snapshot.shipping_address_name ||
						snapshot.customer_address ||
						null;
					await this.cart.load_default_address_for_customer?.(snapshot.customer, preferred);
					if (snapshot.address_display || snapshot.nozom_delivery_location_link_snapshot) {
						this.cart.apply_address_snapshot_to_doc?.({
							customer_address: snapshot.customer_address || "",
							address_display: snapshot.address_display || "",
							shipping_address_name: snapshot.shipping_address_name || "",
							shipping_address: snapshot.shipping_address || "",
							contact_mobile: snapshot.contact_mobile || "",
							nozom_address_title_snapshot: snapshot.nozom_address_title_snapshot || "",
							nozom_customer_phone_snapshot: snapshot.nozom_customer_phone_snapshot || "",
							nozom_delivery_location_link_snapshot:
								snapshot.nozom_delivery_location_link_snapshot || "",
							nozom_fulfillment_method: snapshot.nozom_fulfillment_method || "",
							_selected_address: preferred,
							_local_address_id: snapshot._local_address_id || null,
						});
					}
					this.cart.events.customer_details_updated(this.cart.customer_info);
					this.cart.update_customer_section();
				}
			}

			for (const item of snapshot.items || []) {
				const row = await this.on_cart_update({
					field: "qty",
					value: item.qty,
					item: {
						item_code: item.item_code,
						batch_no: item.batch_no || null,
						serial_no: item.serial_no || "",
						rate: item.rate,
						uom: item.uom,
						stock_uom: item.stock_uom,
					},
				});

				if (!row || $.isEmptyObject(row)) continue;

				if (item.notes) {
					await frappe.model.set_value(row.doctype, row.name, "notes", item.notes);
				}
				if (flt(item.discount_percentage)) {
					await frappe.model.set_value(
						row.doctype,
						row.name,
						"discount_percentage",
						item.discount_percentage
					);
				} else if (flt(item.discount_amount)) {
					await frappe.model.set_value(
						row.doctype,
						row.name,
						"discount_amount",
						item.discount_amount
					);
				}
				if (flt(item.rate) && flt(row.rate) !== flt(item.rate)) {
					await frappe.model.set_value(row.doctype, row.name, "rate", item.rate);
				}
				this.update_cart_html(row);
			}

			if (snapshot.order_notes) {
				await this.frm.set_value("order_notes", snapshot.order_notes);
				this.cart?.set_order_note_value?.(snapshot.order_notes);
			}

			if (snapshot.nozom_order_number) {
				this.frm.doc.nozom_order_number = snapshot.nozom_order_number;
				try {
					await this.frm.set_value("nozom_order_number", snapshot.nozom_order_number);
				} catch (e) {
					this.frm.doc.nozom_order_number = snapshot.nozom_order_number;
				}
				this.cart?.set_order_number_value?.(snapshot.nozom_order_number);
			}

			if (flt(snapshot.additional_discount_percentage)) {
				await this.frm.set_value(
					"additional_discount_percentage",
					snapshot.additional_discount_percentage
				);
			} else if (flt(snapshot.discount_amount)) {
				await this.frm.set_value("discount_amount", snapshot.discount_amount);
			}

			if (cstr(snapshot.apply_discount_on || "").trim()) {
				const basis = cstr(snapshot.apply_discount_on).trim();
				if (nozom_pos.offline?.model_integrity?.set_parent_field) {
					nozom_pos.offline.model_integrity.set_parent_field(
						this.frm,
						"apply_discount_on",
						basis
					);
				} else {
					this.frm.doc.apply_discount_on = basis;
				}
			} else {
				nozom_pos.offline?.totals?.ensure_apply_discount_on?.(this.frm.doc, this.frm);
			}

			if (cstr(snapshot._nozom_local_uuid || "").trim()) {
				this.frm.doc._nozom_local_uuid = cstr(snapshot._nozom_local_uuid).trim();
				this.frm.doc.nozom_local_uuid = this.frm.doc._nozom_local_uuid;
			}
			if (cstr(snapshot.nozom_idempotency_key || "").trim()) {
				this.frm.doc.nozom_idempotency_key = cstr(snapshot.nozom_idempotency_key).trim();
			}
			if (cstr(snapshot.nozom_recipient_name_snapshot || "").trim()) {
				this.frm.doc.nozom_recipient_name_snapshot = snapshot.nozom_recipient_name_snapshot;
			}

			nozom_pos.offline?.totals?.prepare_for_online_save?.(this.frm);

			this.cart?.load_invoice?.();
			if (snapshot._nozom_local_draft_id) {
				this.frm.doc._nozom_local_draft_id = snapshot._nozom_local_draft_id;
			}
			await this.persist_local_cart();
			this.update_draft_btn_state();
			// Cart UI restore is enough — no success toast
		} catch (e) {
			console.error(e);
			(nozom_pos.notify || frappe.show_alert)({
				message: __("Could not fully restore the previous cart."),
				indicator: "orange",
			});
		} finally {
			this._restoring_local_cart = false;
			frappe.dom.unfreeze();
		}
	}

	prepare_components() {
		this.init_item_selector();
		this.init_item_details();
		this.init_item_cart();
		this.init_payments();
		this.init_recent_order_list();
		this.init_order_summary();
		this.init_cashier_tabs();
	}

	/**
	 * Stage 3 — narrow-screen Items/Cart tabs (visibility only; wide layout unchanged).
	 * Breakpoint aligns with Stage 1 stack: ≤900px or tablet portrait ≤1024px.
	 */
	init_cashier_tabs() {
		if (this._cashier_tabs_bound) {
			this.sync_cashier_tabs();
			return;
		}
		this._cashier_tabs_bound = true;
		this._cashier_tab = "items";
		this._main_components_active = true;

		const $app = this.$components_wrapper;
		if (!$app?.length) return;

		if (!$app.children(".nozom-cashier-tabs").length) {
			$app.prepend(`
				<nav class="nozom-cashier-tabs" role="tablist" aria-label="${__("Cashier view")}">
					<button type="button" class="nozom-cashier-tab is-active" role="tab"
						data-nozom-tab="items" aria-selected="true" id="nozom-tab-items">
						<span class="nozom-cashier-tab-label">${__("Items")}</span>
					</button>
					<button type="button" class="nozom-cashier-tab" role="tab"
						data-nozom-tab="cart" aria-selected="false" id="nozom-tab-cart">
						<span class="nozom-cashier-tab-label">${__("Cart")}</span>
						<span class="nozom-cashier-tab-count" aria-hidden="true">0</span>
						<span class="nozom-cashier-tab-total" aria-hidden="true"></span>
					</button>
				</nav>
			`);
		}

		this.$cashier_tabs = $app.children(".nozom-cashier-tabs");
		this.$cashier_tabs
			.off("click.nozom_cashier_tabs")
			.on("click.nozom_cashier_tabs", ".nozom-cashier-tab", (e) => {
				e.preventDefault();
				const tab = $(e.currentTarget).attr("data-nozom-tab");
				if (tab) this.set_cashier_tab(tab);
			});

		const mql = window.matchMedia(
			"(max-width: 900px), (max-width: 1024px) and (orientation: portrait)"
		);
		this._cashier_tabs_mql = mql;
		const on_change = () => this.sync_cashier_tabs();
		if (typeof mql.addEventListener === "function") {
			mql.addEventListener("change", on_change);
		} else if (typeof mql.addListener === "function") {
			mql.addListener(on_change);
		}
		$(window)
			.off("resize.nozom_cashier_tabs orientationchange.nozom_cashier_tabs")
			.on("resize.nozom_cashier_tabs orientationchange.nozom_cashier_tabs", () => {
				clearTimeout(this._cashier_tabs_resize_timer);
				this._cashier_tabs_resize_timer = setTimeout(() => this.sync_cashier_tabs(), 80);
			});

		this.sync_cashier_tabs();
		this.refresh_cashier_tab_summary();
	}

	cashier_tabs_narrow() {
		return Boolean(this._cashier_tabs_mql?.matches);
	}

	cashier_tabs_overlay_open() {
		const shown = ($el) => {
			if (!$el?.length) return false;
			const el = $el[0];
			if (!el || !el.isConnected) return false;
			// Inline display:none from toggle_component — ignore Stage 3 CSS pane hiding.
			const inline = (el.style && el.style.display) || "";
			if (inline === "none") return false;
			if (inline === "flex" || inline === "block") return true;
			return $el.is(":visible");
		};
		return (
			shown(this.item_details?.$component) ||
			shown(this.payment?.$component) ||
			shown(this.recent_order_list?.$component) ||
			shown(this.order_summary?.$component)
		);
	}

	sync_cashier_tabs() {
		const $app = this.$components_wrapper;
		if (!$app?.length) return;

		const narrow = this.cashier_tabs_narrow();
		const main = this._main_components_active !== false;
		const overlay = this.cashier_tabs_overlay_open();
		const enabled = narrow && main && !overlay;

		$app.toggleClass("nozom-cashier-tabs-enabled", enabled);
		$app.toggleClass("nozom-cashier-tabs-suppressed", narrow && (!main || overlay));

		if (!enabled) {
			$app.removeClass("nozom-tab-items nozom-tab-cart");
			this.$cashier_tabs?.attr("hidden", true).attr("aria-hidden", "true");
			return;
		}

		this.$cashier_tabs?.removeAttr("hidden").attr("aria-hidden", "false");
		this.set_cashier_tab(this._cashier_tab || "items", { silent: true });
		this.refresh_cashier_tab_labels();
		this.refresh_cashier_tab_summary();
	}

	set_cashier_tab(tab, { silent = false } = {}) {
		const next = tab === "cart" ? "cart" : "items";
		this._cashier_tab = next;
		const $app = this.$components_wrapper;
		if (!$app?.length) return;

		if ($app.hasClass("nozom-cashier-tabs-enabled")) {
			$app.toggleClass("nozom-tab-items", next === "items");
			$app.toggleClass("nozom-tab-cart", next === "cart");
		}

		const $tabs = this.$cashier_tabs;
		if ($tabs?.length) {
			$tabs.find(".nozom-cashier-tab").each((_, el) => {
				const $btn = $(el);
				const active = $btn.attr("data-nozom-tab") === next;
				$btn.toggleClass("is-active", active).attr("aria-selected", active ? "true" : "false");
			});
		}

		if (!silent && next === "cart") {
			// Keep search/barcode focus behavior intact when returning to Items later.
			this.item_selector?.search_field?.$input?.blur?.();
		}
	}

	refresh_cashier_tab_labels() {
		const T = nozom_pos.t || __;
		const $tabs = this.$cashier_tabs;
		if (!$tabs?.length) return;
		$tabs.attr("aria-label", T("Cashier view"));
		$tabs.find('[data-nozom-tab="items"] .nozom-cashier-tab-label').text(T("Items"));
		$tabs.find('[data-nozom-tab="cart"] .nozom-cashier-tab-label').text(T("Cart"));
	}

	refresh_cashier_tab_summary(frm) {
		const $tabs = this.$cashier_tabs;
		if (!$tabs?.length) return;

		frm = frm || this.frm;
		const doc = frm?.doc || {};
		const items = doc.items || [];
		let qty = 0;
		for (const row of items) {
			qty += flt(row.qty);
		}
		const qty_label = Number.isInteger(qty) ? String(qty) : String(flt(qty, 2));
		const total = erpnext.PointOfSale?.get_invoice_total
			? erpnext.PointOfSale.get_invoice_total(doc)
			: flt(doc.grand_total || doc.rounded_total || 0);
		const currency = doc.currency || "";
		const total_label =
			qty > 0 || flt(total)
				? format_currency(total, currency)
				: format_currency(0, currency);

		const $count = $tabs.find(".nozom-cashier-tab-count");
		const $total = $tabs.find(".nozom-cashier-tab-total");
		$count.text(qty_label).attr("aria-hidden", qty ? "false" : "true");
		$total.text(total_label).attr("aria-hidden", "false");

		const T = nozom_pos.t || __;
		$tabs
			.find('[data-nozom-tab="cart"]')
			.attr(
				"aria-label",
				T("Cart") + `: ${qty_label}, ${total_label}`
			);
	}

	prepare_menu() {
		// Three-dot menu removed — Sync Queue is a dedicated top-bar button.
		this.page.clear_menu();
	}

	prepare_btns() {
		this.bind_lang_switch_delegate();

		// Buttons are moved into .standard-actions after creation. clear_custom_actions()
		// only empties .custom-actions, so previous runs left orphaned top-bar buttons
		// (including a dead language control). Remove all NOZOM top actions first.
		const $head = $(this.page.wrapper).find(".page-head");
		$head
			.find(
				".nozom-home-btn, .nozom-pos-lang-btn, .nozom-sync-queue-btn, .nozom-fullscreen-btn, .nozom-close-pos-btn"
			)
			.remove();

		this.page.clear_custom_actions();
		this.page.clear_icons();
		this.page.clear_menu();

		const home_btn = this.page.add_inner_button(__("Home"), () => {
			window.location.href = "/desk";
		});
		home_btn
			.removeClass("btn-default btn-secondary btn-primary")
			.addClass("nozom-top-action-btn nozom-home-btn")
			.attr("type", "button")
			.attr("title", __("Home"))
			.attr("aria-label", __("Home"))
			.html(frappe.utils.icon("home", "sm"));
		this._home_btn = home_btn;

		const lang = nozom_pos.i18n?.get?.() || "en";
		const lang_label = lang === "ar" ? "EN" : "عربي";
		const lang_title = lang === "ar" ? __("Switch to English") : __("Switch to Arabic");

		// Visible control only — click is handled by delegated page-wrapper listener.
		// Do not return a Promise from an add_inner_button action (Frappe disables the btn).
		const lang_btn = this.page.add_inner_button(lang_label, () => {
			/* delegated */
		});
		lang_btn
			.removeClass("btn-default btn-secondary btn-primary")
			.addClass("nozom-top-action-btn nozom-pos-lang-btn")
			.attr("type", "button")
			.attr("title", lang_title)
			.attr("aria-label", lang_title)
			.prop("disabled", false)
			.html(`<span class="nozom-pos-lang-label nozom-top-action-label">${lang_label}</span>`);
		this._lang_btn = lang_btn;

		const sync_queue_btn = this.page.add_inner_button(__("Sync Queue"), () => {
			nozom_pos.offline?.status_ui?.open_queue?.() || nozom_pos.offline?.conflict_ui?.open?.();
		});
		sync_queue_btn
			.removeClass("btn-default btn-secondary btn-primary")
			.addClass("nozom-top-action-btn nozom-sync-queue-btn")
			.html(
				`<span class="nozom-top-action-label">${__("Sync Queue")}</span><span class="nozom-sync-queue-count badge" hidden>0</span>`
			);
		this._sync_queue_btn = sync_queue_btn;

		const fullscreen_btn = this.page.add_inner_button(__("Fullscreen"), () => {
			nozom_pos.offline?.status_ui?.toggle_fullscreen?.();
		});
		fullscreen_btn
			.removeClass("btn-default btn-secondary")
			.addClass("nozom-top-action-btn nozom-fullscreen-btn")
			.attr("aria-pressed", "false")
			.html(`<span class="nozom-fullscreen-label nozom-top-action-label">${__("Fullscreen")}</span>`);
		this._fullscreen_btn = fullscreen_btn;

		const close_pos_btn = this.page.add_inner_button(
			__("Close POS"),
			this.close_pos.bind(this)
		);
		close_pos_btn
			.removeClass("btn-default btn-secondary btn-success")
			.addClass("nozom-top-action-btn nozom-close-pos-btn");
		this._close_pos_btn = close_pos_btn;

		this.page.clear_primary_action?.();
		this.page.set_secondary_action(__("Recent Orders"), this.toggle_recent_order.bind(this));
		const recent_btn = this.page.btn_secondary;
		if (recent_btn?.length) {
			recent_btn
				.removeClass("btn-default btn-secondary")
				.addClass("nozom-top-action-btn nozom-recent-orders-btn");
		}

		// Order (right): Language → Sync Queue → Fullscreen → Close POS → Recent Orders
		const $actions = $(this.page.wrapper)
			.find(".page-head .standard-actions, .page-head .custom-actions")
			.first();
		if ($actions.length) {
			[lang_btn, sync_queue_btn, fullscreen_btn, close_pos_btn, recent_btn].forEach(($b) => {
				if ($b?.length) $actions.append($b);
			});
		} else {
			if (fullscreen_btn?.length && sync_queue_btn?.length) {
				sync_queue_btn.insertBefore(fullscreen_btn);
			}
			if (fullscreen_btn?.length && close_pos_btn?.length) {
				fullscreen_btn.insertBefore(close_pos_btn);
			}
			if (lang_btn?.length && sync_queue_btn?.length) {
				lang_btn.insertBefore(sync_queue_btn);
			}
		}

		nozom_pos.i18n?.update_lang_button?.();
		nozom_pos.offline?.status_ui?.bind_fullscreen_button?.(fullscreen_btn);
		nozom_pos.offline?.refresh_status?.();
		this.update_draft_btn_state();
		// Re-stamp page-head / actions after button remount
		nozom_pos.i18n?.apply_direction?.(nozom_pos.i18n.get());

		if (window.nozom_pos?.offline?.guards) {
			nozom_pos.offline.guards.init(this, close_pos_btn);
		}

		if (window.nozom_pos?.offline?.network?.on_change && !this._draft_net_bound) {
			this._draft_net_bound = true;
			nozom_pos.offline.network.on_change(() => this.update_draft_btn_state());
		}
	}

	/**
	 * One delegated click handler on the POS page root.
	 * Survives prepare_btns() recreating the language button after each toggle.
	 * Never shares the fullscreen handler.
	 */
	bind_lang_switch_delegate() {
		if (this._lang_delegate_bound) return;
		const $wrap = $(this.page?.wrapper);
		if (!$wrap.length) return;
		this._lang_delegate_bound = true;
		$wrap.on("click.nozom_lang_switch", ".nozom-pos-lang-btn", (e) => {
			e.preventDefault();
			e.stopPropagation();
			if ($(e.currentTarget).prop("disabled")) return;
			nozom_pos.i18n?.toggle?.();
		});
	}

	is_cart_empty() {
		return !(this.frm?.doc?.items || []).some((row) => flt(row.qty));
	}

	is_pos_online() {
		return !window.nozom_pos?.offline?.network || nozom_pos.offline.network.is_online();
	}

	update_draft_btn_state() {
		const has_items = !this.is_cart_empty();
		const online = this.is_pos_online();
		// Draft enabled whenever cart has items — online or offline.
		const draft_enabled = has_items;

		const $btn = this.page?.btn_primary;
		if ($btn?.length) {
			$btn.prop("disabled", !draft_enabled);
			$btn.toggleClass("disabled", !draft_enabled);
			$btn.attr(
				"title",
				!has_items
					? __("Add items to save a draft.")
					: online
					? __("Save current cart as Draft")
					: __("Save Local Draft (offline)")
			);
		}

		this.cart?.update_cart_action_buttons?.({
			has_items,
			online,
			draft_enabled,
		});
	}

	async clear_cart_event() {
		if (!this.$components_wrapper.is(":visible")) return;
		if (this.is_cart_empty()) {
			(nozom_pos.notify || frappe.show_alert)({
				message: __("Cart is already empty."),
				indicator: "orange",
			});
			return;
		}

		return this.cancel_current_order();
	}

	async resolve_missing_income_accounts(frm = this.frm) {
		// NOZOM: resolve missing income accounts without recalculating
		// or rewriting invoices, taxes, prices or payments.
		const missing_income = () =>
			(frm.doc.items || []).filter(
				(row) => row.item_code && !cstr(row.income_account || "").trim()
			);

		const missing_rows = missing_income();
		if (missing_rows.length) {
			const requested = missing_rows.map((row) => ({
				idx: (frm.doc.items || []).indexOf(row) + 1,
				item_code: row.item_code,
				row_name: row.name,
			}));

			const response = await frappe.call({
				method: "nozom_pos.api.income_account.resolve_missing_income_accounts",
				args: {
					company: frm.doc.company,
					pos_profile: frm.doc.pos_profile,
					items: requested.map(({idx, item_code}) => ({idx, item_code})),
				},
				freeze: false,
			});

			if (response?.exc || !Array.isArray(response?.message)) {
				throw new Error(__("Could not resolve Income Accounts."));
			}

			const results = response.message;
			if (results.length !== requested.length) {
				throw new Error(__("Income Account resolution returned incomplete data."));
			}

			// Verify all results before modifying even one row.
			const assignments = requested.map((entry, index) => {
				const result = results[index];
				const row = frm.doc.items?.[entry.idx - 1];
				if (
					!row ||
					row.name !== entry.row_name ||
					row.item_code !== entry.item_code ||
					result?.idx !== entry.idx ||
					result?.item_code !== entry.item_code ||
					!result?.income_account
				) {
					throw new Error(__("Invoice items changed during accounting preparation."));
				}
				return {row, account: result.income_account};
			});

			for (const {row, account} of assignments) {
				if (!cstr(row.income_account || "").trim()) {
					row.income_account = account;
				}
			}

			frm.refresh_field("items");
		}
	}


	clear_draft_payments(frm = this.frm) {
		const doc = frm.doc;

		if (cint(doc.docstatus) !== 0) {
			throw new Error("Only draft invoices can be reset.");
		}

		for (const row of doc.payments || []) {
			row.amount = 0;
			row.base_amount = 0;
			row.reference_no = "";
		}

		doc.paid_amount = 0;
		doc.base_paid_amount = 0;
		doc.change_amount = 0;
		doc.base_change_amount = 0;

		doc.outstanding_amount =
			flt(doc.rounded_total) || flt(doc.grand_total);

		frm.refresh_field("payments");
		frm.refresh_field("paid_amount");
		frm.refresh_field("change_amount");
		frm.refresh_field("outstanding_amount");
	}


	build_draft_print_context(record = null, doc = this.frm.doc) {
		const engine = nozom_pos.offline.print_engine;

		const tx = JSON.parse(JSON.stringify(
			engine.doc_to_tx(doc)
		));

		if (record) {
			tx.server_name = null;
			tx.local_receipt_no = record.local_receipt_no;
			tx.local_uuid = record.local_uuid;
			tx.created_at = record.created_at;
			tx.status = "LOCAL_DRAFT";
		}

		tx.docstatus = 0;
		tx._nozom_draft_print = true;

		const payment_valid = record || (
			Math.abs(flt(doc.paid_amount)) < 0.00001 &&
			!(doc.payments || []).some(
				row => Math.abs(flt(row.amount)) > 0.00001
			)
		);

		tx.paid_amount = 0;
		tx.change_amount = 0;
		tx.outstanding_amount =
			flt(tx.rounded_total) || flt(tx.grand_total);
		tx.payments = [];

		return {
			saved: true,
			tx,
			payment_valid: Boolean(payment_valid),
			name: tx.server_name || tx.local_receipt_no,
			offline: Boolean(record),
			settings: {
				nozom_printing_method:
					this.settings?.nozom_printing_method,
				print_format: this.settings?.print_format,
				print_format_2: this.settings?.print_format_2,
			},
			scope: engine.current_scope(this, tx),
		};
	}

	show_draft_saved_dialog(result) {
		const lang = String(
			nozom_pos.i18n?.get?.() || frappe.boot.lang || "en"
		);

		const ar = lang.toLowerCase().startsWith("ar");

		const esc = frappe.utils.escape_html;

		const order_ref = esc(result?.name || "");

		const kitchen_enabled = Boolean(
			result?.settings?.print_format_2
		);


		const dialog = new frappe.ui.Dialog({
			title: ar ? "تم الحفظ كمسودة" : "Saved as Draft",
			size: "small",
			static: true,
			fields: [{
				fieldtype: "HTML",
				fieldname: "success_html",
			}],
			primary_action_label: ar ? "عملية بيع جديدة" : "New Sale",
			primary_action() {
				dialog.hide();
			},
		});

		dialog.$wrapper.addClass("nozom-draft-success-dialog");

		dialog.fields_dict.success_html.$wrapper.html(`
			<div class="nozom-draft-success-content">
				<div class="nozom-draft-success-icon">
					<svg width="32" height="32" viewBox="0 0 24 24"
						fill="none" stroke="currentColor"
						stroke-width="3" stroke-linecap="round"
						stroke-linejoin="round">
						<path d="M5 12l4 4L19 6"/>
					</svg>
				</div>
				<div class="nozom-draft-success-title">
					${ar ? "تم حفظ المسودة بنجاح" : "Draft Saved Successfully"}

				</div>

				<div class="nozom-draft-reference">
					${order_ref}
				</div>

				<div class="nozom-draft-print-actions">

					<button type="button"
						class="nozom-draft-print-order">
						${ar ? "طباعة المسودة" : "Print Draft"}
					</button>

					${kitchen_enabled ? `
						<button type="button"
							class="nozom-draft-print-kitchen">
							${ar ? "طباعة المطبخ" : "Print Kitchen"}
						</button>
					` : ""}

				</div>
			</div>
		`);


		let printing = false;

		const run_print = async (kitchen) => {
			if (printing) return;

			printing = true;

			const buttons = dialog.$wrapper.find(
				".nozom-draft-print-actions button"
			);

			buttons.prop("disabled", true);

			try {
				const response = await nozom_pos.printing.print_document({
					draft_print: true,
					draft_context: result,
					kitchen,
					settings: result.settings,
				});

				if (!response?.ok && !response?.notified) {
					frappe.msgprint(
						ar ? "تعذر بدء الطباعة" : "Could not start printing"
					);
				}
			} catch (e) {
				console.error(e);
				frappe.msgprint(e.message || __("Printing failed."));
			} finally {
				printing = false;
				buttons.prop("disabled", false);
			}
		};

		dialog.$wrapper.find(
			".nozom-draft-print-order"
		).on("click", () => run_print(false));

		dialog.$wrapper.find(
			".nozom-draft-print-kitchen"
		).on("click", () => run_print(true));

		dialog.show();
	}

	async save_draft_event(opts = {}) {
		if (!opts.from_checkout && !this.$components_wrapper.is(":visible")) return;

		if (this.is_cart_empty()) {
			nozom_pos.notify?.(__("Add items to save a draft."), "orange") ||
				frappe.show_alert({ message: __("Add items to save a draft."), indicator: "orange" });
			return;
		}

		const online = this.is_pos_online();
		frappe.dom.freeze(__("Saving draft..."));
		try {
			if (!online) {
				this.refresh_existing_draft_date();
				const record = await nozom_pos.offline.draft_store.save_or_update(
					this.frm,
					this.get_cart_persist_ctx()
				);
				this.frm.doc._nozom_local_draft_id = record.id;
				const result = this.build_draft_print_context(record);
				await this.clear_local_cart?.();
				frappe.dom.unfreeze();
				this.load_new_invoice_on_pos();
				this.recent_order_list?.refresh_list?.();
				if (!opts.from_checkout) this.show_draft_saved_dialog(result);
				return result;
			}

			// Online: if editing a previously synced local draft, update that server draft
			const local_id = this.frm.doc._nozom_local_draft_id;
			let local_draft = local_id ? await nozom_pos.offline.draft_store.get(local_id) : null;

			if (local_draft?.server_draft_name && local_draft.server_doctype) {
				const server_status = await frappe.db.get_value(
					local_draft.server_doctype,
					local_draft.server_draft_name,
					["docstatus", "status"]
				);
				const meta = server_status?.message || {};
				if (cint(meta.docstatus) !== 0) {
					frappe.throw(
						__("Server draft {0} is no longer editable (status: {1}).", [
							local_draft.server_draft_name,
							meta.status || meta.docstatus,
						])
					);
				}
				await this.sync_draft_invoice_to_frm(
					local_draft.server_doctype,
					local_draft.server_draft_name
				);
			}


            this.refresh_existing_draft_date();
			nozom_pos.offline.totals.prepare_for_online_save(this.frm);

			await this.resolve_missing_income_accounts(this.frm);
			this.clear_draft_payments(this.frm);
			await this.frm.save();
			const result = this.build_draft_print_context();
			if (local_draft) {
				await nozom_pos.offline.draft_store.mark_synced(
					local_draft.id,
					this.frm.doc.doctype,
					this.frm.doc.name
				);
				await nozom_pos.offline.draft_store.resolve(local_draft.id);
			}
			await this.clear_local_cart?.();
			frappe.dom.unfreeze();
			this.load_new_invoice_on_pos();
			this.recent_order_list?.refresh_list?.();
			if (!opts.from_checkout) this.show_draft_saved_dialog(result);
			return result;
		} catch (e) {
			frappe.dom.unfreeze();
			console.error(e);
			nozom_pos.notify?.(e.message || __("Could not save draft."), "red") ||
				frappe.show_alert({
					message: e.message || __("Could not save draft."),
					indicator: "red",
				});
			throw e;
		}
	}

	/**
	 * Destructive cancel: clear cart, delete saved Draft if any, start fresh sale.
	 * Does not touch queued offline completed sales.
	 */
	async cancel_current_order(opts = {}) {
		const run = async () => {
			const frm = this.frm;
			const doc = frm?.doc;
			const online = this.is_pos_online();
			const local_draft_id = doc?._nozom_local_draft_id;

			if (local_draft_id && nozom_pos.offline.draft_store) {
				const draft = await nozom_pos.offline.draft_store.get(local_draft_id);
				if (draft?.server_draft_name && online) {
					try {
						await frappe.call({
							method: "frappe.client.delete",
							args: {
								doctype: draft.server_doctype || doc.doctype,
								name: draft.server_draft_name,
							},
							freeze: true,
							freeze_message: __("Deleting draft..."),
						});
					} catch (e) {
						console.warn("Could not delete synced server draft:", e);
					}
				}
				await nozom_pos.offline.draft_store.remove(local_draft_id);
			}

			if (
				online &&
				doc &&
				!frm.is_new() &&
				cint(doc.docstatus) === 0 &&
				doc.name &&
				!String(doc.name).startsWith("new-")
			) {
				await frappe.call({
					method: "frappe.client.delete",
					args: {
						doctype: doc.doctype,
						name: doc.name,
					},
					freeze: true,
					freeze_message: __("Deleting draft..."),
				});
				frappe.model.clear_doc(doc.doctype, doc.name);
			}

			await this.clear_local_cart?.();
			await this.make_new_invoice();
			this.toggle_recent_order_list(false);
			this.toggle_components(true);
			this.payment?.toggle_component?.(false);
			this.cart?.toggle_checkout_btn?.(true);
			this.update_draft_btn_state();
		};

		if (opts.skip_confirm) {
			return run();
		}

		return new Promise((resolve, reject) => {
			frappe.confirm(
				__(
					"Cancel this order? The cart will be cleared and any saved Draft will be permanently deleted."
				),
				() => run().then(resolve).catch(reject),
				() => resolve(false)
			);
		});
	}

	open_form_view() {
		frappe.model.sync(this.frm.doc);
		frappe.set_route("Form", this.frm.doc.doctype, this.frm.doc.name);
	}

	toggle_recent_order() {
		const show = this.recent_order_list.$component.is(":hidden");
		this.page.btn_secondary.get(0).innerText = show ? __("Hide Recent Orders") : __("Recent Orders");
		this.toggle_recent_order_list(show);
	}

	load_new_invoice_on_pos() {
		frappe
			.run_serially([
				() => frappe.dom.freeze(),
				() => this.make_new_invoice(),
				() => this.clear_local_cart(),
				() => this.toggle_recent_order_list(false),
				() => this.toggle_components(true),
				() => this.update_draft_btn_state(),
			])
			.catch((e) => {
				console.error(e);
			})
			.finally(() => {
				nozom_pos.offline?.request?.force_unfreeze?.() || frappe.dom.unfreeze();
			});
	}

	close_pos() {
		if (!this.$components_wrapper.is(":visible")) return;

		if (nozom_pos.offline?.guards?.is_enabled?.()) {
			nozom_pos.offline.guards.show_blocked();
			return;
		}

		// Dedicated Close Period popup — never navigate to ERPNext Closing Entry form
		if (window.nozom_pos?.close_period?.open) {
			nozom_pos.close_period.open(this);
			return;
		}

		frappe.msgprint(__("Close Period UI is unavailable."));
	}

	init_item_selector() {
		this.item_selector = new erpnext.PointOfSale.ItemSelector({
			wrapper: this.$components_wrapper,
			pos_profile: this.pos_profile,
			settings: this.settings,
			events: {
				item_selected: (args) => this.on_cart_update(args),

				get_frm: () => this.frm || {},
			},
		});
	}

	init_item_cart() {
		this.cart = new erpnext.PointOfSale.ItemCart({
			wrapper: this.$components_wrapper,
			settings: this.settings,
			events: {
				get_frm: () => this.frm,

				cart_item_clicked: (item) => {
					const item_row = this.get_item_from_frm(item);
					this.item_details.toggle_item_details_section(item_row);
				},

				numpad_event: (value, action) => this.update_item_field(value, action),

				checkout: () => this.save_and_checkout(),

				edit_cart: () => this.payment.edit_cart(),

				customer_details_updated: (details) => {
					this.item_selector.load_items_data();
					this.customer_details = details;
					// will add/remove LP payment method
					this.payment.render_loyalty_points_payment_mode();
					this.schedule_cart_persist();
				},

				persist_local_cart: () => this.schedule_cart_persist(),

				clear_cart: () => this.clear_cart_event(),

				save_draft: () => this.save_draft_event(),

				open_customer_order: (doctype, name, local_id) => {
					this.cart.toggle_customer_info(false);
					this.toggle_recent_order_list(true);
					if (local_id) {
						this.open_recent_invoice("Local Offline Sale", local_id);
					} else {
						this.open_recent_invoice(doctype, name);
					}
				},

				on_cart_totals_updated: (frm) => this.refresh_cashier_tab_summary(frm),
			},
		});
	}

	init_item_details() {
		this.item_details = new erpnext.PointOfSale.ItemDetails({
			wrapper: this.$components_wrapper,
			settings: this.settings,
			events: {
				get_frm: () => this.frm,

				toggle_item_selector: (minimize) => {
					this.item_selector.toggle_component(!minimize);
					this.cart.toggle_numpad(minimize);
					// Item details needs the cart pane; suppress Items/Cart tabs while open.
					if (minimize) {
						this.set_cashier_tab("cart", { silent: true });
					}
					this.sync_cashier_tabs();
				},

				form_updated: (item, field, value) => {
					const item_row = frappe.model.get_doc(item.doctype, item.name);
					if (item_row && item_row[field] != value) {
						const args = {
							field,
							value,
							item: this.item_details.current_item,
						};
						return this.on_cart_update(args);
					}

					return Promise.resolve();
				},

				highlight_cart_item: (item) => {
					const cart_item = this.cart.get_cart_item(item);
				},

				item_field_focused: (fieldname) => {
					this.cart.toggle_numpad_field_edit(fieldname);
				},
				set_value_in_current_cart_item: (selector, value) => {
					this.cart.update_selector_value_in_cart_item(
						selector,
						value,
						this.item_details.current_item
					);
				},
				clone_new_batch_item_in_frm: (batch_serial_map, item) => {
					// called if serial nos are 'auto_selected' and if those serial nos belongs to multiple batches
					// for each unique batch new item row is added in the form & cart
					Object.keys(batch_serial_map).forEach((batch) => {
						const item_to_clone = this.frm.doc.items.find((i) => i.name == item.name);
						const new_row = this.frm.add_child("items", { ...item_to_clone });
						// update new serialno and batch
						new_row.batch_no = batch;
						new_row.serial_no = batch_serial_map[batch].join(`\n`);
						new_row.qty = batch_serial_map[batch].length;
						this.frm.doc.items.forEach((row) => {
							if (item.item_code === row.item_code) {
								this.update_cart_html(row);
							}
						});
					});
				},
				remove_item_from_cart: () => this.remove_item_from_cart(),
				get_item_stock_map: () => this.item_stock_map,
				close_item_details: async () => {
					const keyboardEnabled =
						this.cart.keyboard_selection_enabled?.();

					if (!keyboardEnabled) {
						this.item_details.toggle_item_details_section(null);
						this.cart.prev_action = null;
						this.cart.toggle_item_highlight();
						return;
					}

					const doc = this.frm?.doc;
					const selectedName = this.item_details.current_item?.name;

					await this.item_details.toggle_item_details_section(null);
					this.cart.prev_action = null;

					if (this.frm?.doc === doc) {
						this.cart.keyboard_select_cart_row(selectedName);
					}
				},
				get_available_stock: (item_code, warehouse) => this.get_available_stock(item_code, warehouse),
			},
		});
	}

	init_payments() {
		this.payment = new erpnext.PointOfSale.Payment({
			wrapper: this.$components_wrapper,
			settings: this.settings,
			events: {
				get_frm: () => this.frm || {},

				get_customer_details: () => this.customer_details || {},

				toggle_other_sections: (show) => {
					if (show) {
						this.item_details.$component.is(":visible")
							? this.item_details.$component.css("display", "none")
							: "";
						this.item_selector.toggle_component(false);
					} else {
						this.item_selector.toggle_component(true);
					}
					this.sync_cashier_tabs();
				},

				submit_invoice: () => this.submit_invoice_with_offline_support(),
			},
		});
	}

	/**
	 * Submit without frappe.confirm — Confirm Payment in checkout is the final approval.
	 *
	 * Frappe success responses often include `_server_messages` with indicator green
	 * text such as "Submitted". That is NOT an error — only `r.exc` means failure.
	 */
	async submit_invoice_without_confirm() {
		const frm = this.frm;
		const request = window.nozom_pos?.offline?.request;

		// Already submitted (e.g. prior click succeeded, UI missed it) — do not save again.
		if (cint(frm.doc.docstatus) === 1) {
			return frm;
		}

		// Ensure payment rows with amount > 0 carry Mode of Payment + company account.
		const helper = window.nozom_pos?.offline?.payment_modes;
		const refund = cint(frm.doc.is_return) === 1;
		const paid_rows = (frm.doc.payments || []).filter((p) =>
			refund ? flt(p.amount) < -0.0000001 : flt(p.amount) > 0.0000001
		);
		if (paid_rows.length && helper?.list_from_settings) {
			const by_mode = {};
			(helper.list_from_settings(this.settings) || []).forEach((p) => {
				if (p.mode_of_payment && p.account) by_mode[p.mode_of_payment] = p;
			});
			paid_rows.forEach((p) => {
				if (!p.account && by_mode[p.mode_of_payment]?.account) {
					p.account = by_mode[p.mode_of_payment].account;
				}
				if (!p.type && by_mode[p.mode_of_payment]?.type) {
					p.type = by_mode[p.mode_of_payment].type;
				}
			});
			helper.assert_paid_rows_have_accounts?.(frm, paid_rows);
			frm.refresh_field("payments");
		}

		await this.resolve_missing_income_accounts(frm);

		// Stage 55 Finding A: prepare BEFORE hooks is insufficient — hooks / native
		// recalculation may clear or leave required financial fields empty.
		// Prepare once before hooks, then again immediately before mandatory check
		// and again immediately before serialization.
		nozom_pos.offline.totals?.prepare_for_online_save?.(frm);

		frappe.validated = true;
		await frm.script_manager.trigger("before_submit");
		if (!frappe.validated) {
			const err = new Error(__("Could not submit invoice."));
			err.nozom_application_error = true;
			err.exc_type = "ValidationError";
			err.nozom_local_validation = true;
			throw err;
		}

		nozom_pos.offline.totals?.prepare_for_online_save?.(frm);

		if (typeof frappe.ui.form.check_mandatory === "function") {
			const ok = frappe.ui.form.check_mandatory(frm);
			if (!ok) {
				const err = new Error(__("Please complete the required fields."));
				err.nozom_application_error = true;
				err.exc_type = "MandatoryError";
				// Local client validation — must NOT mark backend reachable.
				err.nozom_local_validation = true;
				throw err;
			}
		}

		const app_reject = (reject, r) => {
			const message =
				request?.extract_frappe_error?.(r) ||
				cstr(r?.message) ||
				__("Could not submit invoice.");
			const err = new Error(message);
			const status = cint(r?.http_status || r?.status || 0);
			const exc_type = r?.exc_type || r?.excType || null;
			// Never fabricate ValidationError / HTTP 417 when evidence is missing.
			if (exc_type) {
				err.exc_type = exc_type;
				err.nozom_application_error = true;
			} else if (status === 401 || status === 403) {
				err.exc_type = "PermissionError";
				err.nozom_application_error = true;
				err.nozom_auth_error = true;
			} else if (status > 0 && status !== 502 && status !== 503 && status !== 504 && status !== 408) {
				err.nozom_application_error = true;
				err.exc_type = exc_type;
			} else {
				err.nozom_unknown_outcome = true;
			}
			err._server_messages = r?._server_messages;
			err.responseJSON = r?.responseJSON || r;
			err.status = status;
			if (r && typeof r === "object") {
				err.nozom_transport_evidence = {
					status,
					exc_type,
					exc: r.exc || null,
					_server_messages: r._server_messages || null,
					message: cstr(r.message || message),
				};
			}
			reject(err);
		};

		const is_submitted_doc = (r) => {
			const doc = r?.docs?.[0] || frm.doc;
			return cint(doc?.docstatus) === 1 || cint(frm.doc?.docstatus) === 1;
		};

		// Final financial boundary + durable dispatch marker BEFORE any committing request.
		try {
			nozom_pos.offline.totals?.prepare_for_online_save?.(frm);
		} catch (prep_err) {
			prep_err.nozom_application_error = true;
			prep_err.nozom_local_validation = true;
			throw prep_err;
		}

		const local_uuid = cstr(frm.doc._nozom_local_uuid || frm.doc.nozom_local_uuid || "").trim();
		const identity = nozom_pos.offline?.checkout_identity;
		if (!local_uuid || !identity?.mark_dispatched) {
			const err = new Error(__("Checkout identity is required before submit."));
			err.nozom_application_error = true;
			err.nozom_local_validation = true;
			throw err;
		}
		// Stage 58 — await durable DISPATCHED_UNKNOWN before the request leaves.
		await identity.mark_dispatched(local_uuid, {
			at: new Date().toISOString(),
			path: "frm.save",
			cart_revision: cint(frm.doc._nozom_cart_revision) || 0,
		});
		if (identity.snapshot_unchanged) {
			const record = await identity.load(local_uuid);
			if (record && !identity.snapshot_unchanged(record, frm.doc)) {
				const err = new Error(
					__("Checkout snapshot changed after prepare. Confirm payment again.")
				);
				err.nozom_application_error = true;
				err.nozom_local_validation = true;
				throw err;
			}
		}
		frm.doc._nozom_commit_dispatched = true;

		return new Promise((resolve, reject) => {
			let settled = false;
			const settle = (fn) => (arg) => {
				if (settled) return;
				settled = true;
				fn(arg);
			};

			frm.save(
				"Submit",
				settle((r) => {
					// Success callback from frm.save is a real server round-trip.
					// Do not treat a pre-dispatch local docstatus alone as success.
					if (r && r.exc && !is_submitted_doc(r)) {
						app_reject(reject, r);
						return;
					}
					if (is_submitted_doc(r) || (r && !r.exc)) {
						frm.script_manager
							.trigger("on_submit")
							.then(() => resolve(frm))
							.catch((err) => {
								if (is_submitted_doc(r) || cint(frm.doc?.docstatus) === 1) {
									const soft = err || new Error(__("Post-submit UI refresh failed."));
									soft.nozom_post_submit_ui_failure = true;
									soft.nozom_confirmed_server = true;
									resolve(frm);
									return;
								}
								const e = err || new Error(__("Could not submit invoice."));
								e.nozom_application_error = true;
								reject(e);
							});
						return;
					}
					app_reject(reject, r || {});
				}),
				null,
				settle((r) => {
					if (is_submitted_doc(r) && r?.docs) {
						resolve(frm);
						return;
					}
					// Preserve evidence — never invent ValidationError / HTTP 417.
					if (!r || (typeof r === "object" && !r.exc && !r.exc_type && !r.status && !r.message)) {
						const err = new Error(__("Could not submit invoice."));
						err.nozom_unknown_outcome = true;
						err.nozom_transport_evidence = { empty_on_error: true, raw: r || null };
						reject(err);
						return;
					}
					app_reject(reject, r || {});
				})
			);
		});
	}

	schedule_volatile_refresh_after_invoice(payload = {}) {
		const sync = window.nozom_pos?.offline?.volatile_sync;
		if (!sync?.refresh_after_invoice) return;
		const invoice_name = payload.name || this.frm?.doc?.name;
		const doctype = this.frm?.doc?.doctype || "POS Invoice";
		// Fire-and-forget — never block checkout success or resubmit on refresh failure.
		Promise.resolve(
			sync.refresh_after_invoice({
				controller: this,
				invoice_name,
				doctype,
				local_invoice_id: payload.local_uuid || payload.local_receipt_no || null,
			})
		).catch((e) => console.warn("NOZOM POS volatile refresh:", e));
	}

	schedule_offline_volatile_pending(tx) {
		const sync = window.nozom_pos?.offline?.volatile_sync;
		if (!sync?.record_offline_sale || !tx) return;
		Promise.resolve(
			sync.record_offline_sale({
				controller: this,
				local_invoice_id: tx.local_uuid || tx.id || tx.local_receipt_no,
				doc: this.frm?.doc || tx,
			})
		).catch((e) => console.warn("NOZOM POS offline volatile pending:", e));
	}

	build_checkout_success_payload(submitted, extras = {}) {
		const doc = submitted || this.frm?.doc || {};
		const paid = flt(doc.paid_amount);
		const outstanding = flt(doc.outstanding_amount);
		const inv_total = erpnext.PointOfSale.get_invoice_total
			? erpnext.PointOfSale.get_invoice_total(doc)
			: flt(doc.rounded_total) || flt(doc.grand_total);
		let payment_status = "Paid";
		if (outstanding > 0.0001 && paid <= 0.0001) payment_status = "Unpaid";
		else if (outstanding > 0.0001) payment_status = "Partially Paid";

		const print_format = this.frm?.pos_print_format || this.settings?.print_format;
		const kitchen_format = this.settings?.print_format_2;

		const payload = {
			offline: false,
			doctype: doc.doctype,
			name: doc.name,
			total: inv_total,
			tendered: paid,
			paid_amount: paid,
			outstanding_amount: outstanding,
			payment_status,
			change: flt(doc.change_amount),
			currency: doc.currency,
			nozom_order_number: doc.nozom_order_number || "",
			customer: doc.customer,
			customer_name: doc.customer_name,
			contact_mobile: doc.contact_mobile || "",
			address_display: doc.address_display || "",
			shipping_address: doc.shipping_address || "",
			nozom_address_title_snapshot: doc.nozom_address_title_snapshot || "",
			nozom_customer_phone_snapshot: doc.nozom_customer_phone_snapshot || "",
			nozom_delivery_location_link_snapshot: doc.nozom_delivery_location_link_snapshot || "",
			nozom_fulfillment_method: doc.nozom_fulfillment_method || "",
			has_kitchen: Boolean(kitchen_format),
			print_format,
			kitchen_format,
			letter_head: doc.letter_head || extras.letter_head || "",
			language: doc.language || extras.language || frappe.boot.lang,
			...extras,
		};
		this.schedule_volatile_refresh_after_invoice(payload);
		return payload;
	}

	is_update_after_submit_error(err) {
		const msg = cstr(
			err?.message || err?.nozom_reason || window.nozom_pos?.offline?.request?.extract_frappe_error?.(err) || ""
		).toLowerCase();
		const exc = cstr(err?.exc_type || err?.excType || "");
		return (
			/updateaftersubmit|cannot update after submit|not allowed to change .+ after submission/i.test(
				msg
			) || /UpdateAfterSubmit/i.test(exc)
		);
	}

	async recover_if_already_submitted(extras = {}) {
		const frm = this.frm;
		if (!frm?.doc?.name) return null;
		if (cint(frm.doc.docstatus) === 1) {
			return this.build_checkout_success_payload(frm.doc, extras);
		}
		try {
			await frm.reload_doc();
		} catch (e) {
			/* ignore — fall through */
		}
		if (cint(frm.doc.docstatus) === 1) {
			return this.build_checkout_success_payload(frm.doc, extras);
		}
		return null;
	}



	install_touch_checkout_alerts() {
		if (frappe._nozom_touch_checkout_alerts_installed) return;

		frappe._nozom_touch_checkout_alerts_installed = true;

		const original = frappe.show_alert?.bind(frappe);

		if (!original) return;

		frappe._nozom_original_show_alert = original;

		frappe.show_alert = (...args) => {
			const first = args[0];
			let text = "";

			if (typeof first === "string") {
				text = first;
			} else if (first && typeof first === "object") {
				text = [
					first.message || "",
					first.title || "",
					first.indicator || "",
				].join(" ");
			}

			const normalized = String(text || "").toLowerCase();

			const is_verification =
				normalized.includes("payment outcome could not be confirmed") ||
				normalized.includes("previous checkout attempt for this sale is still unverified") ||
				normalized.includes("do not charge again");

			if (is_verification) {
				this.show_touch_checkout_verification_dialog(text);
				return;
			}

			return original(...args);
		};
	}

	show_touch_checkout_verification_dialog(message = "") {
		const lang = String(
			nozom_pos.i18n?.get?.() || frappe.boot.lang || "en"
		);

		const ar = lang.toLowerCase().startsWith("ar");

		const dialog = new frappe.ui.Dialog({
			title: ar ? "مراجعة حالة السداد" : "Review Payment Status",
			size: "small",
			static: true,
			fields: [{
				fieldtype: "HTML",
				fieldname: "touch_html",
			}],
			primary_action_label: ar ? "الرجوع للطلب" : "Back to Order",
			primary_action: () => dialog.hide(),
		});

		dialog.$wrapper.addClass("nozom-touch-checkout-dialog");

		dialog.fields_dict.touch_html.$wrapper.html(`
			<div class="nozom-touch-checkout-content">
				<div class="nozom-touch-checkout-icon warning">!</div>

				<div class="nozom-touch-checkout-title">
					${ar ? "تعذر تأكيد نتيجة السداد" : "Payment Status Not Confirmed"}
				</div>

				<div class="nozom-touch-checkout-message">
					${ar
						? "تم حفظ عملية البيع للمراجعة. لا تقم بتحصيل المبلغ مرة أخرى قبل مراجعة حالة العملية السابقة."
						: "The sale was preserved for verification. Do not charge the customer again until the previous attempt is reviewed."}
				</div>

				<div class="nozom-touch-checkout-submessage">
					${ar
						? "يمكنك الرجوع للطلب الحالي أو فتح قائمة الطلبات الأخيرة لمراجعة الحالة."
						: "You can go back to the current order or open recent orders to review the saved attempt."}
				</div>

				<div class="nozom-touch-checkout-actions">
					<button type="button" class="nozom-touch-action secondary nozom-touch-open-recent">
						${ar ? "عرض الطلبات الأخيرة" : "Recent Orders"}
					</button>
				</div>
			</div>
		`);

		dialog.$wrapper
			.find(".nozom-touch-open-recent")
			.on("click", () => {
				dialog.hide();
				this.toggle_recent_order?.();
			});

		dialog.show();
	}


	refresh_existing_draft_date() {
		const doc = this.frm?.doc;

		if (!doc || cint(doc.docstatus) !== 0) return;
		if (cint(doc.is_return)) return;

		const existing =
			!doc.__islocal ||
			Boolean(doc._nozom_local_draft_id);

		if (!existing) return;

		const today = frappe.datetime.get_today();

		const now = new Date();

		const time = String(
			frappe.datetime.now_time?.() ||
			now.toTimeString().slice(0, 8)
		).slice(0, 8);

		const old_date = cstr(
			doc.posting_date || today
		).slice(0, 10);

		const old_due = cstr(
			doc.due_date || old_date
		).slice(0, 10);

		const days = Math.max(
			0,
			Math.round(
				(Date.parse(old_due) - Date.parse(old_date))
				/ 86400000
			) || 0
		);

		doc.set_posting_time = 1;
		doc.posting_date = today;
		doc.posting_time = time;

		if (doc.due_date != null) {
			doc.due_date = frappe.datetime.add_days(today, days);
		}

		for (const field of [
			"set_posting_time",
			"posting_date",
			"posting_time",
			"due_date"
		]) {
			this.frm.refresh_field(field);
		}
	}

	prepare_existing_draft_execution() {
		const doc = this.frm?.doc;

		if (!doc || cint(doc.docstatus) !== 0) return;

		if (cint(doc.is_return)) return;

		const existing_draft =
			!doc.__islocal ||
			Boolean(doc._nozom_local_draft_id);

		if (!existing_draft) return;

		const opening = cstr(this.pos_opening || "").trim();

		if (!opening) {
			const error = new Error(
				__("An active POS Opening Entry is required.")
			);

			error.nozom_application_error = true;
			error.nozom_local_validation = true;

			throw error;
		}

		// Bind the checkout identity to the execution opening,
		// never to the opening that originally saved the draft.

		doc.nozom_pos_opening_entry = opening;

		this.frm.refresh_field("nozom_pos_opening_entry");
	}

	async submit_invoice_with_offline_support(opts = {}) {
		this.install_touch_checkout_alerts();
		const from_popup = Boolean(opts.from_checkout_popup);
		const doc = this.frm.doc;
		const network = window.nozom_pos?.offline?.network;
		const queue = window.nozom_pos?.offline?.tx_queue;
		const request = window.nozom_pos?.offline?.request;
		const identity_api = window.nozom_pos?.offline?.checkout_identity;

		// Prevent concurrent checkout attempts (double-click / popup + controller).
		if (this._nozom_checkout_inflight) {
			const err = new Error(__("Checkout is already in progress."));
			err.nozom_application_error = true;
			err.nozom_local_validation = true;
			throw err;
		}
		this._nozom_checkout_inflight = true;

		try {
			this.refresh_existing_draft_date();
			this.prepare_existing_draft_execution();
			if (network?.ensure_fresh) {
				await network.ensure_fresh();
			}

			// Stage 55 Finding E: never force online from navigator.onLine alone.
			// Connectivity chooses the persistence path only.
			const online = !network || network.is_online();

			const letter_head = doc.letter_head;
			const language = doc.language || frappe.boot.lang;
			const total = erpnext.PointOfSale.get_invoice_total
				? erpnext.PointOfSale.get_invoice_total(doc)
				: flt(doc.rounded_total) || flt(doc.grand_total);

			// Reconcile any unresolved identity before retry / new commit.
			await this.recover_unresolved_checkouts({ reason: "before_checkout" });

			// Durable identity BEFORE first committing request (online or offline).
			nozom_pos.offline.totals?.prepare_for_online_save?.(this.frm);
			const checkout_identity = await this.ensure_checkout_identity();
			const persist_ctx = {
				...this.get_cart_persist_ctx(),
				local_uuid: checkout_identity?.local_uuid || this.get_cart_persist_ctx().local_uuid,
				idempotency_key:
					checkout_identity?.idempotency_key || this.get_cart_persist_ctx().idempotency_key,
			};

			const build_offline_success = async () => {
				// Stage 35 — validate available stock (incl. pending) before queueing.
				await this.validate_offline_cart_stock();
				const tx = await queue.enqueue(this.frm, persist_ctx);
				if (checkout_identity?.local_uuid) {
					await identity_api?.mark_confirmed_offline?.(checkout_identity.local_uuid, {
						local_receipt_no: tx.local_receipt_no,
						tx_id: tx.id,
					});
				}
				this.schedule_offline_volatile_pending(tx);
				await this.clear_local_cart();
				if (nozom_pos.offline.sync_worker) {
					await nozom_pos.offline.sync_worker.refresh_ui();
				}
				return {
					offline: true,
					local_receipt_no: tx.local_receipt_no,
					name: tx.local_receipt_no,
					local_uuid: tx.local_uuid || tx.id,
					idempotency_key: tx.idempotency_key || persist_ctx.idempotency_key,
					tx,
					total,
					tendered: flt(tx.paid_amount),
					paid_amount: flt(tx.paid_amount),
					outstanding_amount: flt(tx.outstanding_amount),
					change: flt(tx.change_amount),
					payment_status: tx.payment_status || queue.payment_label(tx),
					currency: doc.currency,
					nozom_order_number: doc.nozom_order_number || "",
					customer: tx.customer || doc.customer,
					customer_name: tx.customer_name || doc.customer_name,
					contact_mobile: tx.contact_mobile || doc.contact_mobile || "",
					address_display: tx.address_display || doc.address_display || "",
					shipping_address: tx.shipping_address || doc.shipping_address || "",
					nozom_address_title_snapshot:
						tx.nozom_address_title_snapshot || doc.nozom_address_title_snapshot || "",
					nozom_customer_phone_snapshot:
						tx.nozom_customer_phone_snapshot || doc.nozom_customer_phone_snapshot || "",
					nozom_delivery_location_link_snapshot:
						tx.nozom_delivery_location_link_snapshot ||
						doc.nozom_delivery_location_link_snapshot ||
						"",
					has_kitchen: true,
					print_format: null,
					kitchen_format: null,
					letter_head,
					language,
				};
			};

			if (!online) {
				if (!queue) {
					const err = new Error(__("Offline queue is unavailable."));
					console.error("NOZOM POS offline queue missing");
					throw err;
				}

				const check = queue.can_queue_sale(doc, this.settings);
				if (!check.ok) {
					console.error("NOZOM POS can_queue_sale failed", check, {
						paid_amount: doc.paid_amount,
						outstanding: doc.outstanding_amount,
						grand_total: doc.grand_total,
						payments: doc.payments,
					});
					const err = new Error(check.reason);
					err.nozom_reason = check.reason;
					err.nozom_application_error = true;
					err.nozom_local_validation = true;
					throw err;
				}

				if (from_popup) {
					return await build_offline_success();
				}

				await this.queue_offline_sale();
				if (checkout_identity?.local_uuid) {
					await identity_api?.mark_confirmed_offline?.(checkout_identity.local_uuid, {});
				}
				return { offline: true };
			}

			try {
				// Already submitted — never save/update again (prevents Cannot Update After Submit).
				if (cint(this.frm.doc.docstatus) === 1) {
					await this.clear_local_cart();
					network?.mark_reachable?.({ reason: "already_submitted" });
					if (checkout_identity?.local_uuid) {
						await identity_api?.mark_confirmed_server?.(checkout_identity.local_uuid, {
							doctype: this.frm.doc.doctype,
							name: this.frm.doc.name,
						});
					}
					if (from_popup) {
						return this.build_checkout_success_payload(this.frm.doc, {
							letter_head,
							language,
						});
					}
					this.toggle_components(false);
					this.toggle_submitted_invoice_summary(true);
					return { doc: this.frm.doc };
				}

				nozom_pos.offline.totals?.prepare_for_online_save?.(this.frm);

				let r;
				if (from_popup) {
					r = await this.submit_invoice_without_confirm();
				} else {
					// Stage 58 — durable dispatch before frm.savesubmit as well.
					const uuid = cstr(
						checkout_identity?.local_uuid ||
							this.frm.doc._nozom_local_uuid ||
							this.frm.doc.nozom_local_uuid ||
							""
					).trim();
					if (!uuid || !identity_api?.mark_dispatched) {
						const err = new Error(__("Checkout identity is required before submit."));
						err.nozom_application_error = true;
						err.nozom_local_validation = true;
						throw err;
					}
					await identity_api.mark_dispatched(uuid, {
						at: new Date().toISOString(),
						path: "frm.savesubmit",
					});
					this.frm.doc._nozom_commit_dispatched = true;
					r = await this.frm.savesubmit();
				}
				await this.clear_local_cart();
				network?.mark_reachable?.({ reason: "submit_ok" });
				if (checkout_identity?.local_uuid) {
					await identity_api?.mark_confirmed_server?.(checkout_identity.local_uuid, {
						doctype: this.frm.doc.doctype,
						name: this.frm.doc.name,
					});
				}

				const submitted = r?.doc || this.frm.doc;
				if (from_popup) {
					return this.build_checkout_success_payload(submitted, { letter_head, language });
				}

				this.toggle_components(false);
				this.toggle_submitted_invoice_summary(true);
				return r;
			} catch (e) {
				console.error("NOZOM POS online submit failed:", e);

				const msg_l = cstr(e?.message || e?.nozom_reason || "").trim().toLowerCase();
				const maybe_already_submitted =
					cint(this.frm?.doc?.docstatus) === 1 ||
					e?.nozom_confirmed_server === true ||
					this.is_update_after_submit_error(e) ||
					msg_l === "submitted" ||
					msg_l === "submitted.";
				if (maybe_already_submitted) {
					const recovered = await this.recover_if_already_submitted({ letter_head, language });
					if (recovered || cint(this.frm?.doc?.docstatus) === 1) {
						await this.clear_local_cart();
						network?.mark_reachable?.({ reason: "submit_recovered" });
						if (checkout_identity?.local_uuid) {
							await identity_api?.mark_confirmed_server?.(checkout_identity.local_uuid, {
								doctype: this.frm.doc.doctype,
								name: this.frm.doc.name,
							});
						}
						if (from_popup) {
							return (
								recovered ||
								this.build_checkout_success_payload(this.frm.doc, {
									letter_head,
									language,
								})
							);
						}
						this.toggle_components(false);
						this.toggle_submitted_invoice_summary(true);
						return { doc: this.frm.doc };
					}
				}

				const dispatched = Boolean(this.frm?.doc?._nozom_commit_dispatched);
				const status = request?.http_status?.(e) || cint(e?.status) || 0;
				const is_timeout = e?.nozom_timeout === true;
				const is_local = e?.nozom_local_validation === true;
				const is_auth = e?.nozom_auth_error === true || status === 401 || status === 403;
				const is_gateway =
					status === 502 || status === 503 || status === 504 || status === 408;
				const is_uncertain_500 =
					status === 500 &&
					!cstr(e?.exc_type || e?.excType || "") &&
					!e?._server_messages &&
					!e?.responseJSON?._server_messages;
				const is_dup = /DuplicateEntryError|NOZOM_CHECKOUT_IDENTITY_EXISTS/i.test(
					cstr(e?.exc_type || e?.title || e?.message || "")
				);

				// DuplicateEntry → reconcile; never blind retry.
				if (is_dup) {
					const reconciled = await this.reconcile_duplicate_identity_error(e);
					if (reconciled?.ok && reconciled.status === "CONFIRMED_SERVER") {
						await this.clear_local_cart();
						network?.mark_reachable?.({ reason: "submit_dup_reconciled" });
						if (from_popup) {
							return this.build_checkout_success_payload(
								{
									...this.frm.doc,
									name: reconciled.name,
									doctype: reconciled.doctype,
									docstatus: 1,
								},
								{ letter_head, language }
							);
						}
						this.toggle_components(false);
						this.toggle_submitted_invoice_summary(true);
						return { doc: this.frm.doc };
					}
					const err = new Error(
						reconciled?.message ||
							__(
								"Checkout identity conflict could not be reconciled. Do not charge again."
							)
					);
					err.nozom_application_error = true;
					err.nozom_unknown_outcome = true;
					err.nozom_checkout_attempt = checkout_identity;
					if (from_popup) throw err;
					(nozom_pos.notify || frappe.show_alert)({ indicator: "orange", message: err.message });
					return null;
				}

				const is_app =
					!is_local &&
					!is_gateway &&
					!is_uncertain_500 &&
					!is_timeout &&
					!e?.nozom_unknown_outcome &&
					(e?.nozom_application_error === true ||
						request?.is_application_error?.(e) === true);
				const has_authoritative_app_response =
					is_app &&
					request?.has_server_response?.(e) === true &&
					!is_gateway &&
					!is_uncertain_500;

				const show_app_error = () => {
					if (is_local) {
						network?.mark_reachable?.({ reason: "local_validation", local_only: true });
					} else if (is_auth) {
						// Auth failure is not ordinary offline availability.
						network?.mark_reachable?.({ reason: "auth_error", local_only: true });
					} else if (has_authoritative_app_response) {
						network?.mark_reachable?.({ reason: "submit_app_error" });
					}
					// Stage 70: pre-dispatch MandatoryError / model-integrity failure
					// must stay PREPARED so an unchanged sale can retry after repair.
					// Do not mark_rejected (that blocks same-fingerprint retry) and
					// never mint a new identity by swallowing a failed transition.
					const is_pre_dispatch_mandatory =
						is_local &&
						!dispatched &&
						(e?.exc_type === "MandatoryError" ||
							e?.nozom_model_integrity_error === true);
					if (
						checkout_identity?.local_uuid &&
						(is_app || is_local) &&
						!dispatched &&
						!is_pre_dispatch_mandatory
					) {
						identity_api
							?.mark_rejected?.(checkout_identity.local_uuid, e?.nozom_transport_evidence || {
								message: cstr(e?.message || ""),
								local: is_local,
								exc_type: e?.exc_type || null,
							})
							.catch(() => {});
					}
					const message =
						request?.extract_frappe_error?.(e) ||
						e?.nozom_reason ||
						e?.message ||
						__("Could not submit invoice.");
					if (from_popup) {
						const err = e instanceof Error ? e : new Error(message);
						err.nozom_application_error = true;
						err.message = message;
						throw err;
					}
					(nozom_pos.notify || frappe.show_alert)({ indicator: "red", message });
					frappe.utils.play_sound("error");
					return null;
				};

				const fail_unknown = async (evidence) => {
					if (checkout_identity?.local_uuid) {
						await identity_api?.mark_unknown?.(checkout_identity.local_uuid, evidence);
					}
					const err = new Error(
						__(
							"Payment outcome could not be confirmed. The sale was preserved for verification — do not charge again."
						)
					);
					err.nozom_unknown_outcome = true;
					err.nozom_application_error = true;
					err.nozom_checkout_attempt = checkout_identity;
					err.nozom_transport_evidence = evidence;
					if (from_popup) throw err;
					(nozom_pos.notify || frappe.show_alert)({
						indicator: "orange",
						message: err.message,
					});
					frappe.utils.play_sound("error");
					return null;
				};

				// Branch order (Stage 58):
				// 1) already handled: recovered submit / duplicate reconcile
				// 2) local validation
				// 3) authoritative app rejection (not gateway / uncertain 500)
				// 4) auth (not network)
				// 5) unknown after possible dispatch
				// 6) Case A never dispatched → offline
				if (is_local) {
					return show_app_error();
				}
				if (is_auth) {
					return show_app_error();
				}
				if (has_authoritative_app_response) {
					return show_app_error();
				}

				const still_browser_online =
					typeof navigator === "undefined" ? true : Boolean(navigator.onLine);
				const is_network = request?.is_network_failure?.(e) === true;

				if (
					dispatched ||
					e?.nozom_unknown_outcome ||
					is_timeout ||
					is_gateway ||
					is_uncertain_500 ||
					(is_network && status === 0)
				) {
					if (is_network) {
						request?.mark_if_unreachable?.(e);
					}
					return await fail_unknown({
						status,
						is_timeout,
						is_gateway,
						is_uncertain_500,
						message: cstr(e?.message || ""),
						evidence: e?.nozom_transport_evidence || null,
					});
				}

				// Case A — never dispatched.
				const case_a_never_dispatched =
					!dispatched && !still_browser_online;
				if (case_a_never_dispatched && queue) {
					request?.mark_if_unreachable?.(e);
					const check = queue.can_queue_sale(doc, this.settings);
					if (check.ok) {
						if (from_popup) return await build_offline_success();
						await this.queue_offline_sale();
						return { offline: true };
					}
					console.error("NOZOM POS fallback queue rejected", check);
					if (from_popup) {
						const err = new Error(check.reason || e.message);
						err.nozom_reason = check.reason || e.message;
						err.nozom_application_error = true;
						throw err;
					}
				}

				return show_app_error();
			}
		} finally {
			this._nozom_checkout_inflight = false;
		}
	}

	async queue_offline_sale() {
		const queue = nozom_pos.offline.tx_queue;
		frappe.dom.freeze(__("Saving offline sale..."));
		try {
			const tx = await queue.enqueue(this.frm, this.get_cart_persist_ctx());
			this.schedule_offline_volatile_pending(tx);
			await this.clear_local_cart();

			const local_doc = queue.to_summary_doc(tx);
			this.toggle_components(false);
			this.order_summary.toggle_component(true);
			this.order_summary.load_summary_of(local_doc, true);

			frappe.show_alert({
				indicator: "orange",
				message: __(
					"Sale queued offline as {0}. It will sync when connection returns.",
					[tx.local_receipt_no]
				),
			});
			frappe.utils.play_sound("submit");

			if (nozom_pos.offline.sync_worker) {
				await nozom_pos.offline.sync_worker.refresh_ui();
			}
			this.update_draft_btn_state();
		} catch (e) {
			console.error(e);
			frappe.show_alert({
				message: e.nozom_reason || e.message || __("Could not queue offline sale."),
				indicator: "red",
			});
			frappe.utils.play_sound("error");
		} finally {
			frappe.dom.unfreeze();
		}
	}

	init_recent_order_list() {
		this.recent_order_list = new erpnext.PointOfSale.PastOrderList({
			wrapper: this.$components_wrapper,
			events: {
				get_pos_profile: () => this.pos_profile,
				get_pos_opening: () => this.pos_opening,
				get_pos_opening_time: () => this.pos_opening_time,
				open_invoice_data: (doctype, name) => this.open_recent_invoice(doctype, name),
				reset_summary: () => this.order_summary.toggle_summary_placeholder(true),
			},
		});
	}

	async open_recent_invoice(doctype, name) {
		if (
			![
				"POS Invoice",
				"Sales Invoice",
				"Local Offline Sale",
				"Local Draft",
			].includes(doctype)
		)
			return;

		if (doctype === "Local Draft" || nozom_pos.offline.draft_store?.is_local_draft_id?.(name)) {
			const draft = await nozom_pos.offline.draft_store.get(name);
			if (!draft) {
				(nozom_pos.notify || frappe.show_alert)({
					message: __("Local Draft not found."),
					indicator: "orange",
				});
				return;
			}
			const local_doc = nozom_pos.offline.draft_store.to_summary_doc(draft);
			this.order_summary.toggle_component(true);
			this.order_summary.load_summary_of(local_doc);
			return;
		}

		// Local pending queue entry
		if (doctype === "Local Offline Sale" || String(name || "").startsWith("LOC-")) {
			const pending = await nozom_pos.offline.tx_queue.list_pending();
			const actionable = (await nozom_pos.offline.tx_queue.list_actionable?.()) || [];
			const tx =
				pending.find((row) => row.local_receipt_no === name || row.id === name) ||
				actionable.find((row) => row.local_receipt_no === name || row.id === name);
			if (!tx) {
				(nozom_pos.notify || frappe.show_alert)({
					message: __("Local offline sale not found."),
					indicator: "orange",
				});
				return;
			}
			const local_doc = nozom_pos.offline.tx_queue.to_summary_doc(tx);
			this.order_summary.toggle_component(true);
			this.order_summary.load_summary_of(local_doc);
			return;
		}

		if (!this.is_pos_online()) {
			const cached = await nozom_pos.offline.catalog.get_recent_order_doc(doctype, name);
			if (!cached) {
				(nozom_pos.notify || frappe.show_alert)({
					message: __("Order details require an online connection."),
					indicator: "orange",
				});
				return;
			}
			this.order_summary.toggle_component(true);
			this.order_summary.load_summary_of(cached);
			return;
		}

		frappe.db.get_doc(doctype, name).then((doc) => {
			nozom_pos.offline.catalog?.cache_recent_order_doc?.(doc);
			this.order_summary.toggle_component(true);
			this.order_summary.load_summary_of(doc);
		});
	}

	init_order_summary() {
		this.order_summary = new erpnext.PointOfSale.PastOrderSummary({
			wrapper: this.$components_wrapper,
			settings: this.settings,
			events: {
				get_frm: () => this.frm,
				get_controller: () => this,
				refresh_list: () => this.recent_order_list?.refresh_list?.(),

				process_return: (doctype, name) => {
					this.recent_order_list.toggle_component(false);
					this.order_summary?.toggle_component?.(false);
					frappe.db.get_doc(doctype, name).then((doc) => {
						frappe.run_serially([
							() => frappe.dom.freeze(__("Preparing return...")),
							() => this.make_invoice_frm(doc.doctype),
							() => this.make_return_invoice(doc),
							() => this.cart.load_invoice(),
							() => this.toggle_components(true),
							() => frappe.dom.unfreeze(),
						]);
					});
				},
				edit_order: (doctype, name) => {
					this.toggle_recent_order();
					return frappe.run_serially([
						() => this.make_invoice_frm(doctype),
						() => this.sync_draft_invoice_to_frm(doctype, name),
						() => this.frm.refresh(name),
						() => this.frm.call("reset_mode_of_payments"),
						() => this.cart.load_invoice(),
						() => this.toggle_components(true),
					]);
				},
				edit_local_draft: (draft_id) => this.edit_local_draft(draft_id),
				delete_local_draft: (draft_id) => this.delete_local_draft(draft_id),
				delete_order: (doctype, name) => {
					frappe.model.with_doctype(doctype, () => {
						frappe.model.delete_doc(doctype, name, () => {
							this.recent_order_list.refresh_list();
						});
					});
				},
				new_order: () => {
					frappe.run_serially([
						() => frappe.dom.freeze(),
						() => this.make_new_invoice(),
						() => this.clear_local_cart(),
						() => this.toggle_components(true),
						() => frappe.dom.unfreeze(),
					]);
				},
				open_in_form_view: (doctype, name) => {
					frappe.run_serially([
						() => frappe.dom.freeze(),
						() => frappe.set_route("Form", doctype, name),
						() => frappe.dom.unfreeze(),
					]);
				},
			},
		});
	}

	async edit_local_draft(draft_id) {
		const draft = await nozom_pos.offline.draft_store.get(draft_id);
		if (!draft) {
			(nozom_pos.notify || frappe.show_alert)({
				message: __("Local Draft not found."),
				indicator: "orange",
			});
			return;
		}

		this.toggle_recent_order_list(false);
		this.toggle_components(true);
		await this.make_new_invoice();
		this.frm.doc._nozom_local_draft_id = draft.id;

		const snapshot = nozom_pos.offline.draft_store.to_cart_snapshot(draft);
		await this.restore_local_cart(snapshot);
		this.frm.doc._nozom_local_draft_id = draft.id;
	}

	async delete_local_draft(draft_id) {
		const draft = await nozom_pos.offline.draft_store.get(draft_id);
		if (!draft) return;

		const do_delete = async () => {
			if (draft.server_draft_name && this.is_pos_online()) {
				try {
					await frappe.call({
						method: "frappe.client.delete",
						args: {
							doctype: draft.server_doctype || "POS Invoice",
							name: draft.server_draft_name,
						},
						freeze: true,
					});
				} catch (e) {
					frappe.msgprint(
						e.message ||
							__("Could not delete server draft. Local draft will still be removed.")
					);
				}
			}
			await nozom_pos.offline.draft_store.remove(draft.id);
			this.recent_order_list?.refresh_list?.();
			(nozom_pos.notify || frappe.show_alert)({
				message: __("Local Draft deleted."),
				indicator: "orange",
			});
		};

		frappe.confirm(__("Delete this Local Draft permanently?"), () => do_delete());
	}

	toggle_recent_order_list(show) {
		this.frm.doc.docstatus === 1
			? this.toggle_submitted_invoice_summary(!show)
			: this.toggle_components(!show);

		this.recent_order_list.toggle_component(show);
		this.order_summary.toggle_component(show);
	}

	toggle_components(show) {
		this._main_components_active = !!show;
		this.cart.toggle_component(show);
		this.cart.toggle_numpad(!show);
		this.cart.toggle_checkout_btn(show);
		this.cart.enable_customer_selection();
		this.item_selector.toggle_component(show);

		// do not show item details or payment if recent order is toggled off
		!show ? this.item_details.toggle_component(false) || this.payment.toggle_component(false) : "";
		this.sync_cashier_tabs();
	}

	toggle_submitted_invoice_summary(show) {
		this.order_summary.toggle_component(show);
		this.order_summary.load_summary_of(this.frm.doc, true);
	}

	make_new_invoice() {
		this._return_source_payments = null;
		return frappe.run_serially([
			() => frappe.dom.freeze(),
			() => this.make_invoice_frm(this.settings.frm_doctype),
			() => this.set_pos_profile_data(),
			() => this.set_pos_profile_status(),
			() => this.cart.load_invoice(),
			() => this.update_draft_btn_state(),
			() => frappe.dom.unfreeze(),
		]);
	}

	make_invoice_frm(doctype) {
		return new Promise((resolve) => {
			if (this.frm && this.frm.doctype == doctype) {
				this.frm = this.get_new_frm(this.frm, doctype);
				this.frm.doc.items = [];
				this.frm.doc.is_pos = 1;
				if (doctype == "Sales Invoice") this.frm.doc.is_created_using_pos = 1;
				resolve();
			} else {
				frappe.model.with_doctype(doctype, () => {
					this.frm = this.get_new_frm(undefined, doctype);
					this.frm.doc.items = [];
					this.frm.doc.is_pos = 1;
					if (doctype == "Sales Invoice") this.frm.doc.is_created_using_pos = 1;
					resolve();
				});
			}
		});
	}

	get_new_frm(_frm, doctype = this.settings.frm_doctype) {
		const page = $("<div>");
		const frm = _frm || new frappe.ui.form.Form(doctype, page, false);
		const name = frappe.model.make_new_doc_and_get_name(doctype, true);
		frm.refresh(name);

		return frm;
	}

	sync_draft_invoice_to_frm(doctype, invoice) {
		return frappe.db.get_doc(doctype, invoice).then((doc) => {
			frappe.model.sync(doc);
		});
	}

	async make_return_invoice(doc) {
		// Preserve original tender rows for checkout refund defaults (positive magnitudes).
		this._return_source_payments = (doc.payments || [])
			.filter((p) => p.mode_of_payment && Math.abs(flt(p.amount)) > 0.0000001)
			.map((p) => ({
				mode_of_payment: p.mode_of_payment,
				amount: Math.abs(flt(p.amount)),
				account: cstr(p.account || "").trim(),
				type: p.type || "",
				default: cint(p.default),
			}));

		return frappe.call({
			method:
				doc.doctype == "POS Invoice"
					? "erpnext.accounts.doctype.pos_invoice.pos_invoice.make_sales_return"
					: "erpnext.accounts.doctype.sales_invoice.sales_invoice.make_sales_return",
			args: {
				source_name: doc.name,
				target_doc: this.frm.doc,
			},
			callback: (r) => {
				frappe.model.sync(r.message);
				frappe.get_doc(r.message.doctype, r.message.name).__run_link_triggers = false;
				// Keep update_stock identical to the original invoice so consolidation
				// credit notes pass ERPNext return validation.
				this.frm.doc.update_stock = cint(doc.update_stock);
				this.set_pos_profile_data().then(() => {
					this.frm.doc.update_stock = cint(doc.update_stock);
				});
			},
		});
	}

	set_pos_profile_data() {
		if (this.company && !this.frm.doc.company) this.frm.doc.company = this.company;
		if (
			(this.pos_profile && !this.frm.doc.pos_profile) |
			(this.frm.doc.is_return && this.pos_profile != this.frm.doc.pos_profile)
		) {
			this.frm.doc.pos_profile = this.pos_profile;
		}
		this.frm.doc.set_warehouse = this.settings.warehouse;

		// Respect POS Profile rounding setting (not only Global Defaults)
		if (this.settings.disable_rounded_total != null) {
			this.frm.doc.disable_rounded_total = cint(this.settings.disable_rounded_total);
		}

		if (!this.frm.doc.company) return;

		const offline = !this.is_pos_online();
		if (offline) {
			return this.apply_offline_pos_bootstrap();
		}

		return this.frm
			.trigger("set_pos_data")
			.then(async () => {
				try {
					await nozom_pos.offline?.payment_modes?.refresh_from_server?.(this, {
						sync_frm: true,
					});
				} catch (e) {
					console.warn("NOZOM POS payment modes refresh after set_pos_data failed", e);
				}
				try {
					await nozom_pos.offline?.catalog?.cache_invoice_bootstrap?.(this.frm, {
						pos_profile: this.pos_profile,
						settings: this.settings,
					});
				} catch (e) {
					console.warn("NOZOM POS bootstrap cache failed", e);
				}
			})
			.catch(async (e) => {
				console.warn("NOZOM POS set_pos_data failed; using offline bootstrap", e);
				nozom_pos.offline?.network?.mark_unreachable?.();
				await this.apply_offline_pos_bootstrap();
			});
	}

	async apply_offline_pos_bootstrap() {
		const frm = this.frm;
		const settings = this.settings || {};
		const bootstrap =
			(await nozom_pos.offline?.catalog?.get_invoice_bootstrap?.(this.pos_profile)) || {};
		const config = (await nozom_pos.offline?.catalog?.get_pos_config?.(this.pos_profile)) || {};
		const cfg_settings = config.settings || settings;

		frm.doc.company = this.company || bootstrap.company || frm.doc.company;
		frm.doc.pos_profile = this.pos_profile;
		frm.doc.set_warehouse =
			settings.warehouse || bootstrap.set_warehouse || config.warehouse || frm.doc.set_warehouse;
		frm.doc.currency = bootstrap.currency || cfg_settings.currency || frm.doc.currency;
		frm.doc.selling_price_list =
			bootstrap.selling_price_list ||
			cfg_settings.selling_price_list ||
			settings.selling_price_list ||
			frm.doc.selling_price_list;
		frm.doc.conversion_rate = flt(bootstrap.conversion_rate) || frm.doc.conversion_rate || 1;
		frm.doc.disable_rounded_total = cint(
			settings.disable_rounded_total != null
				? settings.disable_rounded_total
				: bootstrap.disable_rounded_total
		);
		frm.doc.is_pos = 1;
		if (!cint(frm.doc.is_return)) {
			frm.doc.update_stock = 1;
		} else if (frm.doc.return_against) {
			// Do not force profile update_stock=1 onto returns of older sales.
			frm.doc.update_stock = cint(frm.doc.update_stock);
		}

		if (!frm.doc.customer) {
			const customer = bootstrap.customer || cfg_settings.customer || settings.customer;
			if (customer) {
				frm.doc.customer = customer;
				frm.doc.customer_name =
					bootstrap.customer_name || cfg_settings.customer_name || customer;
			}
		}

		// Payments — prefer live settings (this session) over stale IndexedDB bootstrap.
		const payments =
			(settings.payments && settings.payments.length && settings.payments) ||
			(cfg_settings.payments && cfg_settings.payments.length && cfg_settings.payments) ||
			(bootstrap.payments && bootstrap.payments.length && bootstrap.payments) ||
			[];
		if (payments.length) {
			const helper = nozom_pos.offline?.payment_modes;
			if (helper?.sync_onto_frm) {
				helper.sync_onto_frm(frm, payments);
			} else if (!(frm.doc.payments || []).some((p) => p.mode_of_payment)) {
				frm.clear_table("payments");
				payments.forEach((pay) => {
					if (!pay.mode_of_payment) return;
					const row = frm.add_child("payments");
					row.mode_of_payment = pay.mode_of_payment;
					row.account = pay.account;
					row.type = pay.type;
					row.default = cint(pay.default);
					row.amount = 0;
				});
			}
		}

		// Taxes
		if (bootstrap.taxes?.length && !(frm.doc.taxes || []).length) {
			frm.clear_table("taxes");
			bootstrap.taxes.forEach((t) => {
				const row = frm.add_child("taxes");
				Object.assign(row, {
					charge_type: t.charge_type || "On Net Total",
					account_head: t.account_head,
					description: t.description,
					rate: flt(t.rate),
					cost_center: t.cost_center,
					included_in_print_rate: cint(t.included_in_print_rate),
					tax_amount: 0,
					tax_amount_after_discount_amount: 0,
				});
			});
			frm.doc.taxes_and_charges = bootstrap.taxes_and_charges || frm.doc.taxes_and_charges;
		}

		frm.pos_print_format = bootstrap.print_format || settings.print_format || "";
		frm.set_default_payment = cint(bootstrap.set_default_payment);
		frm.allow_print_before_pay = cint(bootstrap.allow_print_before_pay);

		frm.refresh_field("payments");
		frm.refresh_field("taxes");
		nozom_pos.offline.totals?.recalculate?.(frm);
	}

	set_pos_profile_status() {
		this.page.set_indicator(this.pos_profile, "blue");
	}

	async recalculate_cart_totals() {
		const frm = this.frm;
		const totals = nozom_pos.offline?.totals;
		const assessment = totals?.tax_mode_assessment?.(frm.doc);

		if (assessment?.supported && totals?.recalculate) {
			return totals.recalculate(frm);
		}

		if (!this.is_pos_online()) {
			throw new Error(__(
				"This tax configuration cannot be calculated offline. Connect to complete the sale."
			));
		}

		if (typeof frm.cscript?.calculate_taxes_and_totals !== "function") {
			throw new Error("Native ERPNext calculator unavailable");
		}

		await frm.cscript.calculate_taxes_and_totals();
		return assessment;
	}

	async on_cart_update(args) {
		// Do NOT freeze the whole POS for cart mutations. A dead backend + freeze
		// was leaving cashiers unable to click anything for 30–60s+.
		const network = window.nozom_pos?.offline?.network;
		const request = window.nozom_pos?.offline?.request || {
			with_timeout: (p) => Promise.resolve(p),
			mark_if_unreachable: () => network?.mark_unreachable?.(),
			is_network_failure: () => true,
			force_unfreeze: () => {
				try {
					frappe.dom.unfreeze();
				} catch (e) {
					/* ignore */
				}
			},
		};

		// Local-first: trust current flag. Real request failures mark offline.
		let offline = !this.is_pos_online();
		let item_row = undefined;
		const SERVER_OP_MS = 3000;

		try {
			const warehouse = this.settings?.warehouse || this.frm.doc.set_warehouse;
			if (warehouse) {
				if (offline) {
					this.frm.doc.set_warehouse = warehouse;
				} else if (this.frm.doc.set_warehouse !== warehouse) {
					try {
						await request.with_timeout(
							this.frm.set_value("set_warehouse", warehouse),
							SERVER_OP_MS,
							"warehouse"
						);
					} catch (e) {
						request.mark_if_unreachable(e);
						this.frm.doc.set_warehouse = warehouse;
						offline = !this.is_pos_online();
					}
				}
			}

			let { field, value, item } = args;
			item_row = this.get_item_from_frm(item);
			const item_row_exists = !$.isEmptyObject(item_row);

			const explicit_increment =
				field === "qty" && args.qty_operation === "increment";

			const from_selector =
				field === "qty" && (value === "+1" || explicit_increment);

			if (explicit_increment) {
				const increment = Number(value);

				if (!Number.isFinite(increment) || increment <= 0) {
					throw new Error("Invalid quantity increment");
				}

				value = flt(item_row?.qty || 0) + increment;
			} else if (from_selector) {
				value = flt(item_row?.qty || 0) + flt(value);
			}

			if (item_row_exists) {
				if (field === "qty") value = flt(value);

				if (
					["qty", "conversion_factor"].includes(field) &&
					value > 0 &&
					!this.allow_negative_stock
				) {
					const qty_needed =
						field === "qty" ? value * item_row.conversion_factor : item_row.qty * value;
					if (offline) {
						await this.check_local_stock_availability(
							item_row,
							qty_needed,
							this.frm.doc.set_warehouse
						);
					} else {
						try {
							await request.with_timeout(
								this.check_stock_availability(
									item_row,
									qty_needed,
									this.frm.doc.set_warehouse
								),
								SERVER_OP_MS,
								"stock"
							);
						} catch (e) {
							if (request.is_network_failure(e)) {
								request.mark_if_unreachable(e);
								offline = true;
								await this.check_local_stock_availability(
									item_row,
									qty_needed,
									this.frm.doc.set_warehouse
								);
							} else {
								throw e;
							}
						}
					}
				}

				if (this.is_current_item_being_edited(item_row) || from_selector) {
					const local = window.nozom_pos?.offline?.local_pricing;
					const local_decision =
						!offline &&
						["qty", "uom"].includes(field) &&
						local?.evaluate?.({
							item: { ...item, item_code: item_row.item_code, uom: field === "uom" ? value : item_row.uom },
							frm: this.frm,
							settings: this.settings,
							field,
						});
					if (local_decision?.ok && field === "qty") {
						local.apply_local_qty(item_row, value);
						await this.recalculate_cart_totals();
						this.frm.refresh_field("items");
					} else if (local_decision?.ok && field === "uom") {
						local.apply_local_uom(item_row, local_decision);
						await this.recalculate_cart_totals();
						this.frm.refresh_field("items");
					} else if (offline) {
						await this.apply_offline_item_field_update(item_row, field, value, item, from_selector);
					} else {
						try {
							await request.with_timeout(
								frappe.model.set_value(item_row.doctype, item_row.name, field, value),
								SERVER_OP_MS,
								"cart-update"
							);
							if (item.serial_no && from_selector) {
								await request.with_timeout(
									frappe.model.set_value(
										item_row.doctype,
										item_row.name,
										"serial_no",
										item_row.serial_no + `\n${item.serial_no}`
									),
									SERVER_OP_MS,
									"serial"
								);
							}
						} catch (server_err) {
							// Application errors must not switch the POS to offline mode.
							// Preserve the original error and avoid applying partial local defaults.
							if (request.is_network_failure(server_err)) {
								request.mark_if_unreachable(server_err);
								offline = true;
								await this.apply_offline_item_field_update(
									item_row,
									field,
									value,
									item,
									from_selector
								);
							} else {
								throw server_err;
							}
						}
					}
					this.update_cart_html(item_row);
				}
			} else {
				if (!this.frm.doc.customer) return this.raise_customer_selection_alert();

				const { item_code, batch_no, serial_no, uom, stock_uom } = item;
				let rate = item.rate;

				if (!item_code) return;

				const local = window.nozom_pos?.offline?.local_pricing;
				const local_decision = local?.evaluate?.({
					item,
					frm: this.frm,
					settings: this.settings,
					field,
				});

				if (local_decision?.reject) {
					(nozom_pos.notify || frappe.show_alert)({
						message:
							local_decision.reason === "conversion_missing"
								? __("Conversion factor is missing for this UOM.")
								: __("Price is not set for the item."),
						indicator: "orange",
					});
					frappe.utils.play_sound("error");
					return;
				}

				if (local_decision?.ok && rate == null) {
					rate = local_decision.rate;
					item.rate = rate;
					item.uom = item.uom || local_decision.uom;
				}

				if (offline) {
					const allowed = await this.assert_offline_item_allowed(item);
					if (!allowed) return;
				}

				// Explicit zero is a valid price; only missing/null/undefined is rejected.
				if (rate === undefined || rate === null || rate === "") {
					(nozom_pos.notify || frappe.show_alert)({
						message: __("Price is not set for the item."),
						indicator: "orange",
					});
					frappe.utils.play_sound("error");
					return;
				}
				const new_item = { item_code, batch_no, rate, uom, [field]: value, stock_uom };

				if (serial_no) {
					if (offline) {
						(nozom_pos.notify || frappe.show_alert)({
							message: __("Serial/Batch items require an online connection."),
							indicator: "orange",
						});
						return;
					}
					try {
						await request.with_timeout(
							this.check_serial_no_availablilty(
								item_code,
								this.frm.doc.set_warehouse,
								serial_no
							),
							SERVER_OP_MS,
							"serial-check"
						);
					} catch (e) {
						request.mark_if_unreachable(e);
						(nozom_pos.notify || frappe.show_alert)({
							message: __("Serial/Batch items require an online connection."),
							indicator: "orange",
						});
						return;
					}
					new_item["serial_no"] = serial_no;
				}

				new_item["use_serial_batch_fields"] = 1;
				new_item["warehouse"] = warehouse;
				new_item["price_list_rate"] = flt(rate);
				if (field === "serial_no") new_item["qty"] = value.split(`\n`).length || 0;

				item_row = this.frm.add_child("items", new_item);

				if (field === "qty" && value !== 0 && !this.allow_negative_stock) {
					const qty_needed = value * (item_row.conversion_factor || 1);
					if (offline) {
						await this.check_local_stock_availability(
							item_row,
							qty_needed,
							this.frm.doc.set_warehouse || warehouse
						);
					} else {
						try {
							await request.with_timeout(
								this.check_stock_availability(
									item_row,
									qty_needed,
									this.frm.doc.set_warehouse
								),
								SERVER_OP_MS,
								"stock"
							);
						} catch (e) {
							if (request.is_network_failure(e)) {
								request.mark_if_unreachable(e);
								offline = true;
								await this.check_local_stock_availability(
									item_row,
									qty_needed,
									this.frm.doc.set_warehouse || warehouse
								);
							} else {
								throw e;
							}
						}
					}
				}

				if (offline) {
					await this.apply_offline_new_item_defaults(item_row, item);
				} else if (local_decision?.ok) {
					// Standard fixed-price path: zero static item-detail RPCs.
					local.apply_local_new_item(item_row, local_decision, {
						warehouse: warehouse || this.settings?.warehouse,
					});
					await this.recalculate_cart_totals();
					this.frm.refresh_field("items");
				} else {
					try {
						await request.with_timeout(
							this.trigger_new_item_events(item_row),
							SERVER_OP_MS,
							"item-events"
						);
					} catch (server_err) {
						// Only genuine transport failures may use offline defaults.
						if (request.is_network_failure(server_err)) {
							request.mark_if_unreachable(server_err);
							offline = true;
							await this.apply_offline_new_item_defaults(item_row, item);
						} else {
							throw server_err;
						}
					}
				}

				this.update_cart_html(item_row);

				if (this.item_details.$component.is(":visible")) this.edit_item_details_of(item_row);

				if (
					!offline &&
					this.check_serial_batch_selection_needed(item_row) &&
					!this.item_details.$component.is(":visible")
				)
					this.edit_item_details_of(item_row);
			}
		} catch (error) {
			console.error(error);
			request?.force_unfreeze?.();
			(nozom_pos.notify || frappe.show_alert)({
				message: error.message || __("Could not update cart."),
				indicator: "red",
			});
		} finally {
			request?.force_unfreeze?.();
			this.schedule_cart_persist?.();
			return item_row; // eslint-disable-line no-unsafe-finally
		}
	}

	async assert_offline_item_allowed(item) {
		const local = window.nozom_pos?.offline?.local_pricing;
		if (local?.evaluate) {
			const decision = local.evaluate({
				item,
				frm: this.frm,
				settings: this.settings,
			});
			if (decision?.ok) return true;
			if (decision?.reason === "serial_batch") {
				(nozom_pos.notify || frappe.show_alert)({
					message: __("Serial/Batch items require an online connection."),
					indicator: "orange",
				});
				frappe.utils.play_sound("error");
				return false;
			}
			if (decision?.reject) {
				(nozom_pos.notify || frappe.show_alert)({
					message:
						decision.reason === "conversion_missing"
							? __("Conversion factor is missing for this UOM.")
							: __("Price is not set for the item."),
					indicator: "orange",
				});
				frappe.utils.play_sound("error");
				return false;
			}
			if (decision?.needs_server) {
				(nozom_pos.notify || frappe.show_alert)({
					message: __("This item requires an online connection for pricing."),
					indicator: "orange",
				});
				frappe.utils.play_sound("error");
				return false;
			}
		}

		const cached = await nozom_pos.offline.catalog?.get_cached_item?.({
			pos_profile: this.pos_profile,
			price_list: this.frm.doc.selling_price_list || this.settings?.selling_price_list,
			item_code: item.item_code,
			uom: item.uom,
		});

		// ONLY trust has_serial_no / has_batch_no flags — never treat DOM junk
		// like data-serial-no="null" / "undefined" as proof the item is controlled.
		const has_serial = cint(item.has_serial_no) === 1 || cint(cached?.has_serial_no) === 1;
		const has_batch = cint(item.has_batch_no) === 1 || cint(cached?.has_batch_no) === 1;

		if (has_serial || has_batch) {
			(nozom_pos.notify || frappe.show_alert)({
				message: __("Serial/Batch items require an online connection."),
				indicator: "orange",
			});
			frappe.utils.play_sound("error");
			return false;
		}
		if (cached?.conversion_missing || cached?.conversion_factor == null) {
			(nozom_pos.notify || frappe.show_alert)({
				message: __("Conversion factor is missing for this UOM."),
				indicator: "orange",
			});
			frappe.utils.play_sound("error");
			return false;
		}
		if (cached?.price_missing || (cached && cached.price_list_rate == null && item.rate == null)) {
			(nozom_pos.notify || frappe.show_alert)({
				message: __("Price is not set for the item."),
				indicator: "orange",
			});
			frappe.utils.play_sound("error");
			return false;
		}
		return true;
	}

	async apply_offline_new_item_defaults(item_row, item) {
		const warehouse = this.settings?.warehouse || this.frm.doc.set_warehouse;
		const local = window.nozom_pos?.offline?.local_pricing;
		const decision = local?.evaluate?.({
			item: { ...item, item_code: item_row.item_code, uom: item_row.uom },
			frm: this.frm,
			settings: this.settings,
		});
		if (decision?.ok) {
			local.apply_local_new_item(item_row, decision, { warehouse });
			this.frm.doc.set_warehouse = warehouse;
			if (nozom_pos.offline.totals?.recalculate) {
				nozom_pos.offline.totals.recalculate(this.frm);
			} else {
				this.frm.cscript?.calculate_taxes_and_totals?.();
			}
			this.frm.refresh_field("items");
			return;
		}

		const cached = await nozom_pos.offline.catalog?.get_cached_item?.({
			pos_profile: this.pos_profile,
			price_list: this.frm.doc.selling_price_list || this.settings?.selling_price_list,
			item_code: item_row.item_code,
			uom: item_row.uom,
		});

		if (cached?.conversion_missing || (cached && cached.conversion_factor == null)) {
			throw new Error(__("Conversion factor is missing for this UOM."));
		}
		const conversion_factor = flt(cached?.conversion_factor);
		if (!conversion_factor) {
			throw new Error(__("Conversion factor is missing for this UOM."));
		}
		if (
			(item_row.rate === undefined || item_row.rate === null) &&
			(item.rate === undefined || item.rate === null) &&
			(cached?.price_missing || cached?.price_list_rate == null)
		) {
			throw new Error(__("Price is not set for the item."));
		}
		const rate = item_row.rate != null ? flt(item_row.rate) : flt(item.rate != null ? item.rate : cached?.price_list_rate);
		const qty = flt(item_row.qty) || 1;

		item_row.item_name = cached?.item_name || item_row.item_code;
		item_row.description = cached?.description || "";
		item_row.stock_uom = item_row.stock_uom || cached?.stock_uom || item_row.uom;
		item_row.uom = item_row.uom || cached?.uom || item_row.stock_uom;
		item_row.conversion_factor = conversion_factor;
		item_row.warehouse = warehouse;
		item_row.price_list_rate = rate;
		item_row.rate = rate;
		item_row.amount = flt(rate * qty);
		item_row.stock_qty = flt(qty * conversion_factor);
		item_row.has_serial_no = 0;
		item_row.has_batch_no = 0;
		item_row.use_serial_batch_fields = 1;

		this.frm.doc.set_warehouse = warehouse;
		if (nozom_pos.offline.totals?.recalculate) {
			nozom_pos.offline.totals.recalculate(this.frm);
		} else {
			this.frm.cscript?.calculate_taxes_and_totals?.();
		}
		this.frm.refresh_field("items");
	}

	async apply_offline_item_field_update(item_row, field, value, item, from_selector) {
		if (field === "qty") {
			item_row.qty = flt(value);
			item_row.stock_qty = flt(item_row.qty) * (flt(item_row.conversion_factor) || 1);
			item_row.amount = flt(item_row.rate) * flt(item_row.qty);
		} else if (field === "rate") {
			item_row.rate = flt(value);
			item_row.amount = flt(item_row.rate) * flt(item_row.qty);
		} else if (field === "discount_percentage") {
			item_row.discount_percentage = flt(value);
			const base = flt(item_row.price_list_rate) || flt(item_row.rate);
			item_row.rate = flt(base * (1 - flt(value) / 100));
			item_row.discount_amount = flt(base - item_row.rate);
			item_row.amount = flt(item_row.rate) * flt(item_row.qty);
		} else if (field === "discount_amount") {
			item_row.discount_percentage = 0;
			item_row.discount_amount = flt(value);
			const base = flt(item_row.price_list_rate) || flt(item_row.rate) + flt(value);
			item_row.rate = flt(base - flt(value));
			item_row.amount = flt(item_row.rate) * flt(item_row.qty);
		} else {
			item_row[field] = value;
		}

		if (item?.serial_no && from_selector) {
			item_row.serial_no = (item_row.serial_no || "") + `\n${item.serial_no}`;
		}

		if (!item_row.warehouse) {
			item_row.warehouse = this.settings?.warehouse || this.frm.doc.set_warehouse;
		}

		if (nozom_pos.offline.totals?.recalculate) {
			nozom_pos.offline.totals.recalculate(this.frm);
		} else {
			this.frm.cscript?.calculate_taxes_and_totals?.();
		}
		this.frm.refresh_field("items");
	}

	raise_customer_selection_alert() {
		frappe.dom.unfreeze();
		(nozom_pos.notify || frappe.show_alert)({
			message: __("You must select a customer before adding an item."),
			indicator: "orange",
		});
		frappe.utils.play_sound("error");
	}

	get_item_from_frm({ name, item_code, batch_no, uom, rate }) {
		let item_row = null;
		if (name) {
			item_row = this.frm.doc.items.find((i) => i.name == name);
		} else {
			// if item is clicked twice from item selector
			// then "item_code, batch_no, uom, rate" will help in getting the exact item
			// to increase the qty by one
			const has_batch_no = batch_no !== "null" && batch_no !== null;
			item_row = this.frm.doc.items.find(
				(i) =>
					i.item_code === item_code &&
					(!has_batch_no || (has_batch_no && i.batch_no === batch_no)) &&
					i.uom === uom &&
					i.price_list_rate === flt(rate)
			);
		}

		return item_row || {};
	}

	edit_item_details_of(item_row) {
		this.item_details.toggle_item_details_section(item_row);
	}

	is_current_item_being_edited(item_row) {
		return item_row?.name == this.item_details?.current_item?.name;
	}

	update_cart_html(item_row, remove_item) {
		if (!item_row && !remove_item) return;
		this.cart.update_item_html(item_row, remove_item);
		this.cart.update_totals_section(this.frm);
		this.schedule_cart_persist();
		this.update_draft_btn_state();
	}

	check_serial_batch_selection_needed(item_row) {
		// right now item details is shown for every type of item.
		// if item details is not shown for every item then this fn will be needed
		const serialized = item_row.has_serial_no;
		const batched = item_row.has_batch_no;
		const no_serial_selected = !item_row.serial_no;
		const no_batch_selected = !item_row.batch_no;

		if (
			(serialized && no_serial_selected) ||
			(batched && no_batch_selected) ||
			(serialized && batched && (no_batch_selected || no_serial_selected))
		) {
			return true;
		}
		return false;
	}

	async trigger_new_item_events(item_row) {
		await this.frm.script_manager.trigger("item_code", item_row.doctype, item_row.name);
		await this.frm.script_manager.trigger("qty", item_row.doctype, item_row.name);
	}

	async check_stock_availability(item_row, qty_needed, warehouse) {
		const resp = (await this.get_available_stock(item_row.item_code, warehouse)).message;
		const available_qty = resp[0];
		const is_stock_item = resp[1];
		const is_negative_stock_allowed = resp[2];

		// Do NOT freeze/unfreeze here. Core POS balances these against on_cart_update's
		// outer freeze; our local-first path has no outer freeze, so a trailing
		// frappe.dom.freeze() left the entire POS under a blank overlay.
		const bold_uom = cstr(item_row.stock_uom || "").bold();
		const bold_item_code = cstr(item_row.item_code || "").bold();
		const bold_warehouse = cstr(warehouse || "").bold();
		const bold_available_qty = available_qty.toString().bold();

		if (is_negative_stock_allowed) return;

		if (!(available_qty > 0)) {
			if (is_stock_item) {
				frappe.model.clear_doc(item_row.doctype, item_row.name);
				frappe.throw({
					title: __("Not Available"),
					message: __("Item Code: {0} is not available under warehouse {1}.", [
						bold_item_code,
						bold_warehouse,
					]),
				});
			} else {
				return;
			}
		} else if (is_stock_item && available_qty < qty_needed) {
			frappe.throw({
				message: __(
					"Stock quantity not enough for Item Code: {0} under warehouse {1}. Available quantity {2} {3}.",
					[bold_item_code, bold_warehouse, bold_available_qty, bold_uom]
				),
				indicator: "orange",
			});
			frappe.utils.play_sound("error");
		}
	}

	/**
	 * Stage 35 — offline local stock gate using volatile available qty
	 * (incl. reservations + pending offline deductions).
	 */
	async check_local_stock_availability(item_row, qty_needed, warehouse) {
		if (this.allow_negative_stock) return;
		const stock = window.nozom_pos?.offline?.volatile_stock;
		if (!stock?.check_local_availability) {
			frappe.throw({
				title: __("Not Available"),
				message: __("Stock data is not ready for offline selling."),
			});
		}
		const wh = warehouse || this.frm?.doc?.set_warehouse || this.settings?.warehouse || "";
		const is_stock_item =
			item_row.is_stock_item != null
				? cint(item_row.is_stock_item)
				: cint(
						window.nozom_pos?.offline?.memory_catalog?.get_item?.(item_row.item_code)
							?.is_stock_item ?? 1
				  );
		const result = stock.check_local_availability({
			item_code: item_row.item_code,
			stock_qty_needed: qty_needed,
			warehouse: wh,
			allow_negative_stock: this.allow_negative_stock,
			is_stock_item,
		});
		if (result.ok) return;

		const bold_item_code = cstr(item_row.item_code || "").bold();
		const bold_warehouse = cstr(wh || "").bold();
		if (result.reason === "not_available" || result.reason === "no_stock_data") {
			if (item_row.doctype && item_row.name) {
				try {
					frappe.model.clear_doc(item_row.doctype, item_row.name);
				} catch (e) {
					/* ignore */
				}
			}
			frappe.throw({
				title: __("Not Available"),
				message:
					result.message ||
					__("Item Code: {0} is not available under warehouse {1}.", [
						bold_item_code,
						bold_warehouse,
					]),
			});
		}
		frappe.throw({
			message:
				result.message ||
				__(
					"Stock quantity not enough for Item Code: {0} under warehouse {1}. Available quantity {2} {3}.",
					[
						bold_item_code,
						bold_warehouse,
						cstr(result.available).bold(),
						cstr(item_row.stock_uom || "").bold(),
					]
				),
			indicator: "orange",
		});
		frappe.utils.play_sound("error");
	}

	async validate_offline_cart_stock() {
		if (this.allow_negative_stock) return;
		const items = this.frm?.doc?.items || [];
		const default_wh = this.frm?.doc?.set_warehouse || this.settings?.warehouse || "";
		for (const row of items) {
			if (!row?.item_code || !(flt(row.qty) > 0)) continue;
			const stock_qty = flt(row.stock_qty);
			const needed =
				stock_qty > 0
					? stock_qty
					: flt(row.qty) * (flt(row.conversion_factor) > 0 ? flt(row.conversion_factor) : 1);
			await this.check_local_stock_availability(
				row,
				needed,
				row.warehouse || default_wh
			);
		}
	}

	async check_serial_no_availablilty(item_code, warehouse, serial_no) {
		const method = "erpnext.stock.doctype.serial_no.serial_no.get_pos_reserved_serial_nos";
		const args = { filters: { item_code, warehouse } };
		const res = await frappe.call({ method, args });

		if (res.message.includes(serial_no)) {
			frappe.throw({
				title: __("Not Available"),
				message: __("Serial No: {0} has already been transacted into another POS Invoice.", [
					serial_no.bold(),
				]),
			});
		}
	}

	get_available_stock(item_code, warehouse) {
		const me = this;
		return frappe.call({
			method: "erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability",
			args: {
				item_code: item_code,
				warehouse: warehouse,
			},
			callback(res) {
				if (!me.item_stock_map[item_code]) me.item_stock_map[item_code] = {};
				me.item_stock_map[item_code][warehouse] = res.message;
			},
		});
	}

	update_item_field(value, field_or_action) {
		if (field_or_action === "checkout") {
			this.item_details.toggle_item_details_section(null);
		} else if (field_or_action === "remove") {
			this.remove_item_from_cart();
		} else if (field_or_action === "discount_percentage") {
			if (!this.item_details.$component.is(":visible")) return;
			this.item_details.set_discount_from_numpad(value);
		} else {
			const field_control = this.item_details[`${field_or_action}_control`];
			if (!field_control) return;
			field_control.set_focus();
			if (value !== "" && value != null) {
				const details = this.item_details;
				const name = details.current_item?.name;
				const doctype = details.doctype;

				return Promise.resolve(field_control.set_value(value))
					.then(() => {
						if (details.current_item?.name !== name) return;
						const row = frappe.get_doc(doctype, name);
						return details.sync_item_details_values(row);
					});
			}
		}
	}

	remove_item_from_cart() {
		frappe.dom.freeze();
		const { doctype, name, current_item } = this.item_details;

		return frappe.model
			.set_value(doctype, name, "qty", 0)
			.then(() => {
				frappe.model.clear_doc(doctype, name);
				this.update_cart_html(current_item, true);
				this.item_details.toggle_item_details_section(null);
				frappe.dom.unfreeze();
			})
			.catch((e) => console.log(e));
	}

	async save_and_checkout() {
		// Open payment UI first — do NOT save/submit/queue before cashier confirms payment.
		try {
			if (window.nozom_pos?.checkout_popup) {
				this.payment?.toggle_component?.(false);
				this.item_selector?.toggle_component?.(true);
				const opened = await nozom_pos.checkout_popup.open(this);
				if (opened === false) {
					this.cart?.toggle_checkout_btn?.(true);
					return false;
				}
				return true;
			}
			// Fallback to classic payment panel
			this.payment.checkout();
			return true;
		} catch (e) {
			console.error(e);
			this.cart?.toggle_checkout_btn?.(true);
			frappe.show_alert({
				message: e.message || __("Could not open checkout."),
				indicator: "red",
			});
			return false;
		}
	}
};

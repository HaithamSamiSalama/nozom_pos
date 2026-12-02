erpnext.PointOfSale.PastOrderList = class {
	constructor({ wrapper, events }) {
		this.wrapper = wrapper;
		this.events = events;
		this.active_status = "All";
		this.current_period_only = true;
		this.filters_expanded = false;
		this.from_date = "";
		this.to_date = "";

		this.init_component();
	}

	init_component() {
		this.prepare_dom();
		this.make_filter_section();
		this.bind_events();
	}

	prepare_dom() {
		this.wrapper.append(
			`<section class="past-order-list">
				<div class="filter-section">
					<div class="nozom-status-toolbar">
						<div class="status-chips"></div>
						<button type="button" class="nozom-filter-toggle" aria-expanded="false" aria-controls="nozom-recent-order-filters"><span class="nozom-filter-arrow" aria-hidden="true">▾</span> <span class="nozom-filter-toggle-label"></span></button>
					</div>
					<div id="nozom-recent-order-filters" class="status-search-fields" hidden>
						<div class="nozom-filter-search-row"><div class="search-field"></div><label class="nozom-current-period-label"><input type="checkbox" class="nozom-current-period-only" checked><span class="nozom-current-period-text"></span></label></div>
						<div class="date-filter-row">
							<div class="from-date-field"></div>
							<div class="to-date-field"></div>
							<button type="button" class="btn btn-default today-date-filter">
								${__("Today")}
							</button>
							<button type="button" class="btn btn-default yesterday-date-filter">
								${__("Yesterday")}
							</button>
							<button type="button" class="btn btn-default all-date-filter">
								${__("All Dates")}
							</button>
						</div>
					</div>
				</div>
				<div class="invoices-container"></div>
			</section>`
		);

		this.$component = this.wrapper.find(".past-order-list");
		this.$invoices_container = this.$component.find(".invoices-container");
		this.$status_chips = this.$component.find(".status-chips");
		this.$component.prepend(`<style>
		.past-order-list .filter-section>.label{display:none!important}
		.past-order-list .nozom-status-toolbar{display:flex!important;align-items:center;gap:8px;min-width:0;width:100%;direction:inherit}
		.past-order-list .status-chips{display:flex!important;flex:1 1 auto;min-width:0;flex-wrap:nowrap!important;gap:4px!important;overflow-x:auto!important;scrollbar-width:thin;padding:3px 0 5px!important}
		.past-order-list .status-search-fields[hidden]{display:none!important}
		.past-order-list .status-search-fields:not([hidden]){display:block!important}
		.past-order-list .from-date-field .control-label,.past-order-list .to-date-field .control-label{display:none!important}
		.past-order-list .from-date-field input,.past-order-list .to-date-field input{width:100%;text-align:inherit}
		.past-order-list .date-filter-row .from-date-field,.past-order-list .date-filter-row .to-date-field{min-width:0}
		.past-order-list .status-chip{flex:0 0 auto!important;white-space:nowrap!important;padding:6px 8px!important;height:32px!important;min-height:32px!important;box-sizing:border-box!important;display:inline-flex!important;align-items:center!important;justify-content:center!important;font-size:11px!important;font-weight:700!important;line-height:1.25!important;border:1px solid var(--tab-border)!important;color:var(--tab-text)!important;background:var(--tab-bg)!important;border-radius:7px!important}
		.past-order-list .status-chip.is-active{background:var(--tab-active)!important;color:#fff!important;border-color:var(--tab-active)!important}
		.past-order-list .status-chip.is-all{--tab-bg:#f3f4f6;--tab-text:#374151;--tab-border:#d1d5db;--tab-active:#374151}
		.past-order-list .status-chip.is-paid{--tab-bg:#dcfce7;--tab-text:#166534;--tab-border:#86efac;--tab-active:#15803d}
		.past-order-list .status-chip.is-partial{--tab-bg:#ffedd5;--tab-text:#9a3412;--tab-border:#fdba74;--tab-active:#c2410c}
		.past-order-list .status-chip.is-unpaid{--tab-bg:#fee2e2;--tab-text:#991b1b;--tab-border:#fca5a5;--tab-active:#b91c1c}
		.past-order-list .status-chip.is-draft{--tab-bg:#dbeafe;--tab-text:#1d4ed8;--tab-border:#93c5fd;--tab-active:#1d4ed8}
		.past-order-list .status-chip.is-return{--tab-bg:#e5e7eb;--tab-text:#111827;--tab-border:#9ca3af;--tab-active:#111827}
		.past-order-list .status-chip.is-cancelled{--tab-bg:#f3f4f6;--tab-text:#6b7280;--tab-border:#d1d5db;--tab-active:#6b7280}
		.past-order-list .status-chip.is-consolidated{--tab-bg:#f3e8ff;--tab-text:#7e22ce;--tab-border:#d8b4fe;--tab-active:#7e22ce}
		.past-order-list .nozom-filter-toggle{border:1px solid #cbd5e1;background:#fff;border-radius:7px;white-space:nowrap;flex:0 0 auto;padding:6px 8px;color:#475569;font-size:11px;font-weight:650;cursor:pointer;text-align:center;height:32px;min-height:32px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:3px}
		.past-order-list .nozom-filter-toggle:focus-visible{outline:2px solid #2563eb;outline-offset:2px}
		.past-order-list .nozom-filter-search-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
		.past-order-list .nozom-filter-search-row .search-field{flex:1 1 200px;min-width:150px}
		.past-order-list .search-field input{width:100%;text-align:inherit}
		.past-order-list .date-filter-row{display:flex;align-items:center;gap:7px;flex-wrap:wrap}

        /* NOZOM STAGE42 FILTER SPACING */
        .past-order-list .status-search-fields:not([hidden]){padding-top:8px!important}
        .past-order-list .nozom-filter-search-row{margin-bottom:13px!important}
        .past-order-list .date-filter-row{margin-top:0!important;row-gap:8px!important}
        .past-order-list .search-field .form-group{margin-bottom:0!important}

		.past-order-list .date-filter-row .from-date-field,.past-order-list .date-filter-row .to-date-field{flex:1 1 140px;min-width:120px}
		.past-order-list .date-filter-row .form-group{margin-bottom:0!important}
		.past-order-list .date-filter-row .form-control,.past-order-list .date-filter-row input{border-radius:999px!important;min-height:34px!important;height:34px!important;box-sizing:border-box!important}
		.past-order-list .date-filter-row .today-date-filter,.past-order-list .date-filter-row .yesterday-date-filter,.past-order-list .date-filter-row .all-date-filter{border-radius:999px!important;height:34px!important;min-height:34px!important;padding:5px 14px!important;display:inline-flex!important;align-items:center!important;justify-content:center!important;white-space:nowrap!important;font-weight:600!important}

		.past-order-list .nozom-current-period-label{display:flex;align-items:center;gap:5px;white-space:nowrap;cursor:pointer;font-size:12px;font-weight:650;margin:0}
		.past-order-list .nozom-current-period-only{width:17px;height:17px;accent-color:#2563eb;margin:0}
		</style>`);
	}

	bind_events() {
		this.search_field.$input.on("input", (e) => {
			clearTimeout(this.last_search);
			this.last_search = setTimeout(() => {
				const search_term = e.target.value;
				this.refresh_list(search_term, this.active_status);
			}, 300);
		});

		// Delegated event survives language re-renders; one state controls both visibility and label.
		this.$component.off("click.nozomRecentFilters", ".nozom-filter-toggle");
		this.$component.on("click.nozomRecentFilters", ".nozom-filter-toggle", (event) => {
			event.preventDefault();
			event.stopPropagation();
			this.filters_expanded = !this.filters_expanded;
			this.update_filter_toggle();
		});
		this.$component.find(".nozom-current-period-only").on("change", (event) => {
			this.current_period_only = Boolean(event.target.checked);
			this.refresh_list();
		});
		const me = this;
		this.$status_chips.on("click", ".status-chip", function () {
			const status = $(this).attr("data-status");
			me.set_active_status(status);
			me.refresh_list();
		});

		this.$invoices_container.on("click", ".invoice-wrapper", function () {
			const invoice_clicked = $(this);
			const invoice_doctype = invoice_clicked.attr("data-invoice-doctype");
			const invoice_name = unescape(invoice_clicked.attr("data-invoice-name"));

			$(".invoice-wrapper").removeClass("invoice-selected");
			invoice_clicked.addClass("invoice-selected");

			me.events.open_invoice_data(invoice_doctype, invoice_name);
		});
	}

	make_filter_section() {
		const t = (text) => nozom_pos.i18n?.t?.(text) || __(text);

		const chips = [
			{ key: "All", label: t("All"), css: "is-all" },
			{ key: "Paid", label: t("Paid"), css: "is-paid" },
			{ key: "Partly Paid", label: t("Partially Paid"), css: "is-partial" },
			{ key: "Unpaid", label: t("Unpaid"), css: "is-unpaid" },
			{ key: "Draft", label: t("Draft"), css: "is-draft" },
			{ key: "Return", label: t("Return"), css: "is-return" },
			{ key: "Cancelled", label: t("Cancelled"), css: "is-cancelled" },
			{ key: "Consolidated", label: t("Consolidated"), css: "is-consolidated" },
		];

		this.$status_chips.html(
			chips
				.map(
					(c) =>
						`<button type="button" class="status-chip ${c.css}" data-status="${c.key}">${c.label}</button>`
				)
				.join("")
		);

		if (!this.search_field) {
			this.search_field = frappe.ui.form.make_control({
				df: {
					label: t("Search"),
					fieldtype: "Data",
					placeholder: t("Search by invoice id or customer name"),
				},
				parent: this.$component.find(".search-field"),
				render_input: true,
			});
			this.search_field.toggle_label(false);
		} else {
			this.search_field.df.placeholder = t("Search by invoice id or customer name");
			this.search_field.$input?.attr(
				"placeholder",
				t("Search by invoice id or customer name")
			);
		}

		if (!this.from_date_field) {
			this.from_date_field = frappe.ui.form.make_control({
				df: {
					label: t("From Date"),
					fieldtype: "Date",
					default: this.from_date,
				},
				parent: this.$component.find(".from-date-field"),
				render_input: true,
			});
			this.from_date_field.set_value(this.from_date);
		}

		if (!this.to_date_field) {
			this.to_date_field = frappe.ui.form.make_control({
				df: {
					label: t("To Date"),
					fieldtype: "Date",
					default: this.to_date,
				},
				parent: this.$component.find(".to-date-field"),
				render_input: true,
			});
			this.to_date_field.set_value(this.to_date);
		}

		// Apply the POS language to the actual search input, not only its wrapper.
		const arabic_search = (window.nozom_pos?.i18n?.get?.() || frappe.boot?.lang || "en").startsWith("ar");
		this.search_field.$input?.attr({ dir: arabic_search ? "rtl" : "ltr" });
		this.search_field.$input?.css("text-align", arabic_search ? "right" : "left");

		this.from_date_field.df.label = t("From Date");
		this.to_date_field.df.label = t("To Date");
		this.from_date_field.refresh();
		this.to_date_field.refresh();
		// Placeholder is inside the date control (no extra label above it).
		// Input direction follows the POS language, not the OS or date format.
		const arabic_dates = (window.nozom_pos?.i18n?.get?.() || frappe.boot?.lang || "en").startsWith("ar");
		[
			[this.from_date_field, arabic_dates ? "من تاريخ" : "From Date"],
			[this.to_date_field, arabic_dates ? "إلى تاريخ" : "To Date"],
		].forEach(([control, placeholder]) => {
			control.$input?.attr({ placeholder, dir: arabic_dates ? "rtl" : "ltr", "aria-label": placeholder });
			control.$input?.css("text-align", arabic_dates ? "right" : "left");
		});

		this.from_date_field.$input
			.off("change.nozomRecentDate")
			.on("change.nozomRecentDate", () => {
				this.from_date = this.from_date_field.get_value() || frappe.datetime.get_today();
				this.refresh_list();
			});

		this.to_date_field.$input
			.off("change.nozomRecentDate")
			.on("change.nozomRecentDate", () => {
				this.to_date = this.to_date_field.get_value() || frappe.datetime.get_today();
				this.refresh_list();
			});

		this.$component
			.find(".today-date-filter")
			.off("click.nozomRecentDate")
			.on("click.nozomRecentDate", () => {
				this.reset_date_filter_to_today();
				this.refresh_list();
			})
			.text(t("Today"));

		this.$component
			.find(".yesterday-date-filter")
			.off("click.nozomRecentDate")
			.on("click.nozomRecentDate", () => {
				this.reset_date_filter_to_yesterday();
				this.refresh_list();
			})
			.text((window.nozom_pos?.i18n?.get?.() || frappe.boot?.lang || "en").startsWith("ar") ? "أمس" : t("Yesterday"));

		this.$component
			.find(".all-date-filter")
			.off("click.nozomRecentDate")
			.on("click.nozomRecentDate", () => {
				this.clear_date_filter();
				this.refresh_list();
			})
			.text((window.nozom_pos?.i18n?.get?.() || frappe.boot?.lang || "en").startsWith("ar") ? "الكل" : "All");

		this.status_field = {
			get_value: () => this.active_status,
			set_value: (v) => this.set_active_status(v),
		};

		const ar = (window.nozom_pos?.i18n?.get?.() || frappe.boot?.lang || "en").startsWith("ar");
		const names = ar ? { All:"الكل", Paid:"مسددة", "Partly Paid":"سداد جزئي", Unpaid:"غير مسددة", Draft:"مسودة", Return:"مرتجع", Cancelled:"ملغية", Consolidated:"مجمعة" } : {};
		this.$status_chips.find(".status-chip").each(function () {
			const label = names[$(this).attr("data-status")];
			if (label) $(this).text(label);
		});
		this.$component.find(".nozom-current-period-text").text(ar ? "فواتير الفترة فقط" : "Current period only");
		this.$component.find(".nozom-current-period-only").prop("checked", this.current_period_only);
		this.update_filter_toggle();
		this.set_active_status(this.active_status || "All");
	}

	update_filter_toggle() {
		const ar = (window.nozom_pos?.i18n?.get?.() || frappe.boot?.lang || "en").startsWith("ar");
		this.$component.find(".nozom-filter-toggle").attr("aria-expanded", String(this.filters_expanded));
		this.$component.find(".status-search-fields").prop("hidden", !this.filters_expanded);
		this.$component.find(".nozom-filter-arrow").text(this.filters_expanded ? "▴" : "▾");
		this.$component.find(".nozom-filter-toggle-label").text(this.filters_expanded ? (ar ? "إخفاء الفلاتر" : "Hide filters") : (ar ? "إظهار الفلاتر" : "Show filters"));
	}

	refresh_i18n_labels() {
		this.make_filter_section();
	}

	set_active_status(status) {
		this.active_status = status || "Paid";
		this.$status_chips.find(".status-chip").removeClass("is-active");
		this.$status_chips.find(`.status-chip[data-status="${this.active_status}"]`).addClass("is-active");
	}

	reset_date_filter_to_today() {
		const today = frappe.datetime.get_today();
		this.from_date = today;
		this.to_date = today;
		this.from_date_field?.set_value?.(today);
		this.to_date_field?.set_value?.(today);
	}

	reset_date_filter_to_yesterday() {
		const yesterday = frappe.datetime.add_days(frappe.datetime.get_today(), -1);
		this.from_date = yesterday;
		this.to_date = yesterday;
		this.from_date_field?.set_value?.(yesterday);
		this.to_date_field?.set_value?.(yesterday);
	}

	clear_date_filter() {
		this.from_date = "";
		this.to_date = "";
		this.from_date_field?.set_value?.("");
		this.to_date_field?.set_value?.("");
	}

	is_date_in_range(value, from_date, to_date) {
		const date = String(value || "").slice(0, 10);
		if (!date) return false;
		if (from_date && date < from_date) return false;
		if (to_date && date > to_date) return false;
		return true;
	}

	async refresh_list() {
		const request = window.nozom_pos?.offline?.request;
		const network = window.nozom_pos?.offline?.network;
		this.events.reset_summary();
		const search_term = this.search_field.get_value();
		const status = this.active_status;
		const pos_profile = this.events.get_pos_profile?.() || "";
		const current_opening = this.events.get_pos_opening?.() || "";
		const current_period_only = Boolean(this.current_period_only);
		// Only a specific POS Opening Entry ID proves current-period membership.
		// Empty string means "All Dates" — do not coerce to today.
		const from_date = this.from_date_field
			? cstr(this.from_date_field.get_value() || "")
			: cstr(this.from_date || "");
		const to_date = this.to_date_field
			? cstr(this.to_date_field.get_value() || "")
			: cstr(this.to_date || "");

		if (from_date && to_date && from_date > to_date) {
			frappe.msgprint(__("From Date can not be after To Date"));
			return;
		}

		this.from_date = from_date;
		this.to_date = to_date;

		this.$invoices_container.html("");

		const online = !network || network.is_online();

		try {
			if (!online) {
				await this.render_offline_list({ search_term, status, pos_profile, from_date, to_date, current_period_only, pos_opening_entry: current_opening });
				return;
			}

			const response = await (request
				? request.call({
						method: "nozom_pos.api.orders.get_past_order_list",
						args: { search_term, status, from_date, to_date, current_period_only: cint(current_period_only), pos_opening_entry: current_opening },
						timeout_ms: 3000,
						timeout_label: "recent-orders",
				  })
				: new Promise((resolve, reject) => {
						frappe.call({
							method: "nozom_pos.api.orders.get_past_order_list",
							freeze: false,
							args: { search_term, status, from_date, to_date, current_period_only: cint(current_period_only), pos_opening_entry: current_opening },
							callback: (r) => resolve(r),
							error: (err) => reject(err),
						});
				  }));

			const rows = response.message || [];
			await nozom_pos.offline.catalog?.cache_recent_orders?.(rows, pos_profile);
			rows.forEach((invoice) => {
				this.$invoices_container.append(this.get_invoice_html(invoice));
			});
			await this.prepend_pending_local_sales({ search_term, status, from_date, to_date, current_period_only, pos_opening_entry: current_opening });
			await this.prepend_local_drafts({ search_term, status, pos_profile, from_date, to_date, current_period_only, pos_opening_entry: current_opening });
		} catch (e) {
			console.warn(e);
			network?.mark_unreachable?.({ reason: "recent_orders_failed" });
			await this.render_offline_list({ search_term, status, pos_profile, from_date, to_date, current_period_only, pos_opening_entry: current_opening });
		} finally {
			request?.force_unfreeze?.();
		}
	}

	async prepend_pending_local_sales({
		search_term = "",
		status = "All",
		from_date = "",
		to_date = "",
		current_period_only = false,
		pos_opening_entry = "",
	} = {}) {
		if (!window.nozom_pos?.offline?.tx_queue) return;

		const pending = await nozom_pos.offline.tx_queue.list_pending();
		const term = (search_term || "").toLowerCase().trim();
		pending
			.slice()
			.reverse()
			.forEach((tx) => {
				const tx_date = String(tx.queued_at || tx.created_at || "").slice(0, 10);
				if (!this.is_date_in_range(tx_date, from_date, to_date)) return;
				if (current_period_only && (!pos_opening_entry || String(tx.nozom_pos_opening_entry || tx.pos_opening_entry || tx.pos_opening || tx.payload?.nozom_pos_opening_entry || tx.payload?.pos_opening_entry || tx.payload?.pos_opening || "") !== String(pos_opening_entry))) return;

				const pay = tx.payment_status || nozom_pos.offline.tx_queue.payment_label?.(tx) || "Paid";
				if (status === "Paid" && pay !== "Paid") return;
				if (status === "Partly Paid" && pay !== "Partially Paid") return;
				if (status === "Unpaid" && !["Unpaid", "Overdue"].includes(pay)) return;
				if (status === "Draft" || status === "Cancelled" || status === "Return") return;
				if (
					status &&
					!["All", "Paid", "Partly Paid", "Unpaid", "Overdue", "Consolidated"].includes(status)
				) {
					return;
				}

				const hay = `${tx.local_receipt_no || ""} ${tx.customer || ""} ${
					tx.customer_name || ""
				} ${tx.nozom_order_number || ""}`.toLowerCase();
				if (term && !hay.includes(term)) return;
				this.$invoices_container.prepend(this.get_pending_invoice_html(tx));
			});
	}

	async prepend_local_drafts({
		search_term = "",
		status = "All",
		pos_profile = "",
		from_date = "",
		to_date = "",
		current_period_only = false,
		pos_opening_entry = "",
	} = {}) {
		if (!window.nozom_pos?.offline?.draft_store) return;
		if (status === "Cancelled") return;
		if (status && !["All", "Draft"].includes(status)) return;

		const drafts = await nozom_pos.offline.draft_store.list({ pos_profile, search_term });
		drafts.forEach((draft) => {
			const draft_date = String(draft.updated_at || draft.created_at || "").slice(0, 10);
			if (!this.is_date_in_range(draft_date, from_date, to_date)) return;
			if (current_period_only && (!pos_opening_entry || String(draft.nozom_pos_opening_entry || draft.pos_opening_entry || draft.pos_opening || "") !== String(pos_opening_entry))) return;
			this.$invoices_container.prepend(this.get_local_draft_html(draft));
		});
	}

	get_local_draft_html(draft) {
		const posting_datetime = frappe.datetime.str_to_user(
			(draft.updated_at || draft.created_at || "").replace("T", " ").slice(0, 19) ||
				frappe.datetime.now_datetime()
		);
		const sync_badge = draft.server_draft_name
			? `<span class="nozom-cache-badge">${__("Synced")}</span>`
			: `<span class="nozom-pending-badge">${__("Pending Sync")}</span>`;
		return `<div class="invoice-wrapper is-local-draft" data-invoice-doctype="Local Draft" data-invoice-name="${escape(
			draft.local_receipt_no || draft.id
		)}">
				<div class="invoice-name-customer">
					<div class="invoice-customer">
						${frappe.ellipsis(draft.customer_name || draft.customer || "", 20)}
					</div>
					<div class="invoice-name">${draft.local_receipt_no || draft.id}

						${sync_badge}
					</div>
				</div>
				<div class="nozom-invoice-payment-status"
					style="flex:0 0 auto;align-self:center;margin:0 8px;min-width:94px;text-align:center;">
					${this.get_payment_badge({docstatus: 0, status: "Draft"})}
				</div>
				<div class="invoice-total-date">
					<div class="invoice-total">${format_currency(
						draft.grand_total || draft.rounded_total,
						draft.currency
					) || 0}</div>
					<div class="invoice-date">${posting_datetime}</div>
				</div>
			</div>
			<div class="seperator"></div>`;
	}

	async render_offline_list({ search_term, status, pos_profile, from_date, to_date, current_period_only, pos_opening_entry }) {
		const cached =
			(await nozom_pos.offline.catalog?.search_recent_orders?.({
				search_term,
				status,
				pos_profile,
				from_date,
				to_date,
				current_period_only,
				pos_opening_entry,
			})) || [];

		await this.prepend_pending_local_sales({ search_term, status, from_date, to_date, current_period_only, pos_opening_entry });
		await this.prepend_local_drafts({ search_term, status, pos_profile, from_date, to_date, current_period_only, pos_opening_entry });

		cached.forEach((invoice) => {
			this.$invoices_container.append(this.get_invoice_html({ ...invoice, _from_cache: true }));
		});

		if (!this.$invoices_container.children().length) {
			this.$invoices_container.html(
				`<div class="text-muted p-3">${__("No cached or pending orders available offline.")}</div>`
			);
		}
	}

	get_pending_invoice_html(tx) {
		const posting_datetime = frappe.datetime.str_to_user(
			(tx.queued_at || "").replace("T", " ").slice(0, 19) || frappe.datetime.now_datetime()
		);
		const pay = tx.payment_status || nozom_pos.offline.tx_queue.payment_label?.(tx) || "Paid";
		const pay_label =
			pay === "Partially Paid"
				? __("Partially Paid")
				: pay === "Unpaid"
				? __("Unpaid")
				: __("Paid");
		return `<div class="invoice-wrapper is-pending-sync" data-invoice-doctype="Local Offline Sale" data-invoice-name="${escape(
			tx.local_receipt_no || tx.id
		)}">
				<div class="invoice-name-customer">
					<div class="invoice-customer">
						${frappe.ellipsis(tx.customer_name || tx.customer || "", 20)}
					</div>
					<div class="invoice-name">${tx.local_receipt_no || tx.id}
						<span class="nozom-pending-badge">${__("Pending Sync")}</span>
						<span class="nozom-pay-badge is-${frappe.scrub(pay)}">${pay_label}</span>
					</div>
					<div class="invoice-pay-meta text-muted">
						${__("Total")}: ${format_currency(flt(tx.rounded_total) || flt(tx.grand_total), tx.currency)}
						· ${__("Paid")}: ${format_currency(flt(tx.paid_amount), tx.currency)}
						· ${__("Outstanding")}: ${format_currency(flt(tx.outstanding_amount), tx.currency)}
					</div>
				</div>
				<div class="invoice-total-date">
					<div class="invoice-total">${format_currency(tx.grand_total || tx.rounded_total, tx.currency) || 0}</div>
					<div class="invoice-date">${posting_datetime}</div>
				</div>
			</div>
			<div class="seperator"></div>`;
	}

	get_payment_status(invoice) {
		const total = Math.max(0, flt(invoice.grand_total || invoice.rounded_total || 0));
		const paid = Math.max(0, flt(invoice.nozom_collection_paid ?? invoice.paid_amount ?? 0));
		const outstanding = Math.max(0, flt(invoice.nozom_collection_outstanding ?? invoice.outstanding_amount ?? 0));
		const raw = String(invoice.payment_status || invoice.status || "").toLowerCase();
		if (cint(invoice.docstatus) === 2 || raw === "cancelled" || cint(invoice.is_return) || cint(invoice.docstatus) === 0) return null;
		const epsilon = 0.005;
		// POS Invoice already consolidated: paid_amount is historical source payment;
		// do not interpret the POS status "Consolidated" as "Paid".
		if (invoice.doctype === "POS Invoice" && (raw === "consolidated" || invoice.consolidated_invoice)) {
			if (total <= epsilon) return null;
			if (paid >= total - epsilon) return "Paid";
			return paid > epsilon ? "Partly Paid" : "Unpaid";
		}
		if (total <= epsilon) return null;
		if (outstanding > epsilon) {
			return (paid > epsilon || total - outstanding > epsilon) ? "Partly Paid" : "Unpaid";
		}
		if (paid >= total - epsilon || raw === "paid" || raw === "closed" || raw === "consolidated") return "Paid";
		if (raw === "partly paid" || raw === "partially paid") return "Partly Paid";
		if (raw === "unpaid" || raw === "overdue") return "Unpaid";
		return "Paid";
	}

	get_payment_badge(invoice) {

		if (
			invoice.docstatus != null &&
			cint(invoice.docstatus) === 0 &&
			String(invoice.status || "").toLowerCase() !== "cancelled"
		) {
			const arabic = String(
				window.nozom_pos?.i18n?.get?.()
				|| frappe.boot?.lang || "en"
			).startsWith("ar");

			return `<span class="nozom-invoice-payment-badge nozom-native-draft-badge"
				style="display:inline-flex!important;
				align-items:center!important;
				justify-content:center!important;
				max-width:100%;
				padding:6px 10px!important;
				border-radius:999px!important;
				font-size:12px!important;
				line-height:1.3!important;
				font-weight:700!important;
				white-space:nowrap!important;
				background:#dbeafe!important;
				color:#1d4ed8!important;
				border:1px solid #93c5fd!important;">
				${arabic ? "مسودة" : "Draft"}
			</span>`;
		}

		// NOZOM STAGE10K — Return display badge only.
		const is_return = cint(invoice.is_return) === 1;
		const is_cancelled = cint(invoice.docstatus) === 2
			|| String(invoice.status || "").toLowerCase() === "cancelled";

		if (is_return && !is_cancelled && cint(invoice.docstatus) === 1) {
			const arabic = String(
				window.nozom_pos?.i18n?.get?.()
				|| frappe.boot?.lang || "en"
			).startsWith("ar");

			return `<span class="nozom-invoice-payment-badge nozom-return-badge"
				style="display:inline-flex!important;
				align-items:center!important;
				justify-content:center!important;
				max-width:100%;
				padding:6px 10px!important;
				border-radius:999px!important;
				font-size:12px!important;
				line-height:1.3!important;
				font-weight:700!important;
				white-space:nowrap!important;
				background:#eeeeee!important;
				color:#000000!important;
				border:1px solid #222222!important;">
				${arabic ? "مرتجع" : "Return"}
			</span>`;
		}

		const state = this.get_payment_status(invoice);
		if (!state) return "";
		const arabic = (window.nozom_pos?.i18n?.get?.() || frappe.boot?.lang || "en").startsWith("ar");
		const labels = arabic
			? { Paid: "مسدد", "Partly Paid": "سداد جزئي", Unpaid: "غير مسددة" }
			: { Paid: "Paid", "Partly Paid": "Partially Paid", Unpaid: "Unpaid" };
		const palettes = {
			Paid: "background:#dcfce7!important;color:#166534!important;border:1px solid #86efac!important;",
			"Partly Paid": "background:#ffedd5!important;color:#9a3412!important;border:1px solid #fdba74!important;",
			Unpaid: "background:#fee2e2!important;color:#991b1b!important;border:1px solid #fca5a5!important;",
		};
		return `<span class="nozom-invoice-payment-badge" style="display:inline-flex!important;align-items:center!important;justify-content:center!important;max-width:100%;padding:6px 10px!important;border-radius:999px!important;font-size:12px!important;line-height:1.3!important;font-weight:700!important;white-space:nowrap!important;${palettes[state]}">${labels[state]}</span>`;
	}

	get_invoice_html(invoice) {
		const posting_datetime = frappe.datetime.str_to_user(
			(invoice.posting_date || "") + " " + (invoice.posting_time || "")
		);
		const cache_badge = invoice._from_cache
			? `<span class="nozom-cache-badge">${__("Cached")}</span>`
			: "";
		const is_cancelled =
			cint(invoice.docstatus) === 2 || String(invoice.status || "") === "Cancelled";
		const cancelled_badge = is_cancelled
			? `<span class="nozom-cancelled-badge">${__("Cancelled")}</span>`
			: "";
		const wrapper_class = is_cancelled ? "invoice-wrapper is-cancelled" : "invoice-wrapper";
		const payment_badge = this.get_payment_badge(invoice);
		return `<div class="${wrapper_class}" data-invoice-doctype="${
			invoice.doctype || "POS Invoice"
		}" data-invoice-name="${escape(invoice.name)}">
				<div class="invoice-name-customer">
					<div class="invoice-customer">
						<svg class="mr-2" width="12" height="12" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round">
							<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>
						</svg>
						${frappe.ellipsis(invoice.customer_name || invoice.customer || "", 20)}
					</div>
					<div class="invoice-name">${invoice.name}${cancelled_badge}${cache_badge}</div>
				</div>
				<div class="nozom-invoice-payment-status" style="flex:0 0 auto;align-self:center;margin:0 8px;min-width:94px;text-align:center;">${payment_badge}</div>
				<div class="invoice-total-date">
					<div class="invoice-total">${format_currency(invoice.grand_total, invoice.currency) || 0}</div>
					<div class="invoice-date">${posting_datetime}</div>
				</div>
			</div>
			<div class="seperator"></div>`;
	}

	toggle_component(show) {
		if (show) {
			// Default to active POS opening, including shifts crossing midnight.
			this.current_period_only = true;
			this.$component.find(".nozom-current-period-only").prop("checked", true);
			this.clear_date_filter();
			this.$component.css("display", "flex");
			this.refresh_list();
		} else {
			this.$component.css("display", "none");
		}
	}
};

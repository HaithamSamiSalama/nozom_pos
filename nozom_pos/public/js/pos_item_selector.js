import onScan from "onscan.js";

erpnext.PointOfSale.item_selector_helpers = {
	normalize_items_message(message) {
		if (Array.isArray(message)) {
			return { items: message };
		}
		if (!message || typeof message !== "object") {
			return { items: [] };
		}
		const items = Array.isArray(message.items) ? message.items : [];
		return { ...message, items };
	},

	search_memo_key({ pos_profile = "", price_list = "", item_group = "", search_term = "" } = {}) {
		return [pos_profile || "", price_list || "", item_group || "", search_term || ""].join("\0");
	},

	item_list_signature(items) {
		return (items || [])
			.map((item) =>
				[
					item.item_code || "",
					item.item_name || "",
					item.price_list_rate ?? "",
					item.uom || "",
					item.currency || "",
					item.actual_qty ?? "",
					item.barcode || "",
					item.batch_no || "",
					item.serial_no || "",
				].join("\x1f")
			)
			.join("\0");
	},

	is_current_request(token, current) {
		return token != null && token === current;
	},
};

erpnext.PointOfSale.ItemSelector = class {
	// eslint-disable-next-line no-unused-vars
	constructor({ frm, wrapper, events, pos_profile, settings }) {
		this.wrapper = wrapper;
		this.events = events;
		this.pos_profile = pos_profile;
		this.scale_settings = settings;
		this._scale_scan_queue = Promise.resolve();
		this._scale_pending = 0;
		this.hide_images = settings.hide_images;
		this.item_display_class = this.hide_images ? "hide-item-image" : "show-item-image";
		this.auto_add_item = settings.auto_add_item_to_cart;
		this._items_request_token = 0;
		this.search_index = {};

		this.item_ready_group = this.get_parent_item_group();
		this.inti_component();
	}

	next_items_request_token() {
		this._items_request_token = (this._items_request_token || 0) + 1;
		return this._items_request_token;
	}

	is_current_items_request(token) {
		return erpnext.PointOfSale.item_selector_helpers.is_current_request(
			token,
			this._items_request_token
		);
	}

	normalize_items_message(message) {
		return erpnext.PointOfSale.item_selector_helpers.normalize_items_message(message);
	}

	invalidate_search_memo() {
		this.search_index = {};
	}

	current_search_term() {
		return this.search_field?.$input?.[0]?.value || "";
	}

	inti_component() {
		this.prepare_dom();
		this.make_search_bar();
		this.load_items_data();
		this.load_item_groups();
		this.bind_events();
		this.attach_shortcuts();
	}

	prepare_dom() {
		this.wrapper.append(
			`<section class="items-selector">
				<div class="item-group-column"></div>
				<div class="items-selector-content">
					<div class="filter-section">
						<div class="search-field"></div>
						<div class="item-group-field" style="display: none;"></div>
					</div>
					<div class="items-container"></div>
				</div>
			</section>`
		);

		this.$component = this.wrapper.find(".items-selector");
		this.$item_group_column = this.$component.find(".item-group-column");
		this.$items_container = this.$component.find(".items-container");

		this.$items_container.addClass(this.item_display_class);
	}

	async get_parent_item_group() {
		const mem = window.nozom_pos?.offline?.memory_catalog;
		const ready = await this.memory_catalog_ready();
		const local_groups = ready ? mem?.get_groups?.() : null;
		const local_label = ready ? mem?.get_parent_item_group_label?.() : null;
		// When local groups exist for the exact current scope, never call
		// get_parent_item_group / Item Group get_list.
		if (local_groups) {
			this.item_group = this.parent_item_group = local_label || "All Item Groups";
			return;
		}
		const online = !window.nozom_pos?.offline?.network || nozom_pos.offline.network.is_online();
		if (!online) {
			this.item_group = this.parent_item_group = "All Item Groups";
			return;
		}
		try {
			const request = window.nozom_pos?.offline?.request;
			const r = request
				? await request.call({
						method: "erpnext.selling.page.point_of_sale.point_of_sale.get_parent_item_group",
						args: { pos_profile: this.pos_profile },
						timeout_ms: 2000,
						timeout_label: "item-group",
				  })
				: await frappe.call({
						method: "erpnext.selling.page.point_of_sale.point_of_sale.get_parent_item_group",
						args: { pos_profile: this.pos_profile },
						freeze: false,
				  });
			if (r.message) this.item_group = this.parent_item_group = r.message;
		} catch (e) {
			nozom_pos.offline?.network?.mark_unreachable?.({ reason: "parent_item_group" });
			this.item_group = this.parent_item_group = "All Item Groups";
		}
	}

	async resolve_memory_scope() {
		const catalog = window.nozom_pos?.offline?.catalog;
		if (!catalog?.resolve_scope_key) return null;
		const doc = this.events.get_frm?.()?.doc || {};
		const price_list = doc.selling_price_list || this.price_list || "";
		const warehouse = doc.set_warehouse || window.cur_pos?.settings?.warehouse || "";
		const company =
			doc.company || window.cur_pos?.company || window.cur_pos?.settings?.company || "";
		return catalog.resolve_scope_key({
			pos_profile: this.pos_profile,
			price_list,
			warehouse,
			company,
		});
	}

	async memory_catalog_ready() {
		const mem = window.nozom_pos?.offline?.memory_catalog;
		if (!mem?.is_ready_for_scope) return false;
		const resolved = await this.resolve_memory_scope();
		if (!resolved?.scope) return false;
		return mem.is_ready_for_scope(resolved.scope);
	}

	async ensure_price_list_once() {
		if (this.price_list) return this.price_list;
		const cfg = await nozom_pos.offline?.catalog?.get_pos_config?.(this.pos_profile);
		this.price_list =
			cfg?.price_list ||
			cfg?.settings?.selling_price_list ||
			this.events.get_frm()?.doc?.selling_price_list ||
			"";
		if (this.price_list) return this.price_list;

		const online = !window.nozom_pos?.offline?.network || nozom_pos.offline.network.is_online();
		if (online && !this._price_list_fetched) {
			this._price_list_fetched = true;
			try {
				const res = await frappe.db.get_value(
					"POS Profile",
					this.pos_profile,
					"selling_price_list"
				);
				this.price_list = res.message?.selling_price_list || this.price_list;
			} catch (e) {
				/* keep empty */
			}
		}
		return this.price_list;
	}

	async load_items_data() {
		await this.item_ready_group;

		const token = this.next_items_request_token();
		this.start_item_loading_animation();
		await this.ensure_price_list_once();

		const search_term = this.current_search_term();
		this.get_items({ search_term, request_token: token })
			.then((response) => {
				if (!this.is_current_items_request(token)) return;
				const message = this.normalize_items_message(response?.message);
				this.render_item_list(message.items);
			})
			.finally(() => {
				if (!this.is_current_items_request(token)) return;
				this.stop_item_loading_animation();
			});
	}

	async load_item_groups() {
		const render = (groups) => {
			this.$item_group_column.empty();
			const $all_btn = $(`<div class="item-group-btn active">${__("All Items")}</div>`);
			$all_btn.on("click", () => {
				this.item_group = "";
				this.invalidate_search_memo();
				this.filter_items({
					search_term: this.current_search_term(),
					allow_auto_add: false,
				});
				this.set_item_selector_filter_label("");
				this.$item_group_column.find(".item-group-btn").removeClass("active");
				$all_btn.addClass("active");
			});
			this.$item_group_column.append($all_btn);

			(groups || []).forEach((group) => {
				const name = group.name || group;
				// Skip pure folder roots that duplicate the All Items button.
				if (String(name).toLowerCase() === "all item groups") return;
				const $btn = $(`<div class="item-group-btn">${frappe.utils.escape_html(name)}</div>`);
				$btn.on("click", () => {
					this.item_group = name;
					this.invalidate_search_memo();
					this.filter_items({
						search_term: this.current_search_term(),
						allow_auto_add: false,
					});
					this.set_item_selector_filter_label(name);
					this.$item_group_column.find(".item-group-btn").removeClass("active");
					$btn.addClass("active");
				});
				this.$item_group_column.append($btn);
			});
		};

		const ready = await this.memory_catalog_ready();
		const mem_groups = ready
			? window.nozom_pos?.offline?.memory_catalog?.get_groups?.()
			: null;
		if (mem_groups) {
			render(mem_groups);
			return;
		}

		const online = !window.nozom_pos?.offline?.network || nozom_pos.offline.network.is_online();
		const cached = await nozom_pos.offline?.catalog?.get_item_groups?.(this.pos_profile);
		if (cached?.length || !online) {
			render(cached || []);
			return;
		}

		const request = window.nozom_pos?.offline?.request;
		try {
			const r = request
				? await request.call({
						method: "frappe.client.get_list",
						args: {
							doctype: "Item Group",
							fields: ["name"],
							order_by: "name asc",
							limit_page_length: 0,
							filters: { is_group: 0 },
						},
						timeout_ms: 2500,
						timeout_label: "item-groups",
				  })
				: await frappe.call({
						method: "frappe.client.get_list",
						freeze: false,
						args: {
							doctype: "Item Group",
							fields: ["name"],
							order_by: "name asc",
							limit_page_length: 0,
							filters: { is_group: 0 },
						},
				  });
			if (r.message) {
				try {
					await nozom_pos.offline?.catalog?.cache_item_groups?.(this.pos_profile, r.message);
				} catch (e) {
					/* ignore */
				}
				render(r.message);
			}
		} catch (e) {
			nozom_pos.offline?.network?.mark_unreachable?.({ reason: "item_groups" });
			render(cached || []);
		}
	}

	get_items({
		start = 0,
		page_length = 40,
		search_term = "",
		request_token = null,
		barcode_mode = false,
	} = {}) {
		const doc = this.events.get_frm().doc;
		const price_list = (doc && doc.selling_price_list) || this.price_list;
		let { item_group, pos_profile } = this;
		const catalog = window.nozom_pos?.offline?.catalog;
		const mem = window.nozom_pos?.offline?.memory_catalog;
		const network = window.nozom_pos?.offline?.network;
		const online = !network || network.is_online();
		const me = this;
		const token = request_token == null ? this._items_request_token : request_token;

		// Stage 11: memory only when bound to the exact current scope.
		const from_memory = async () => {
			const ready = await me.memory_catalog_ready();
			if (!ready || !mem?.search) return null;
			const result = mem.search({
				search_term,
				item_group,
				start,
				page_length,
				barcode_mode: barcode_mode || Boolean(me.barcode_scanned),
			});
			return {
				message: {
					items: result.items || [],
					barcode: result.barcode || null,
					barcode_status: result.barcode_status || null,
					uom: result.uom || null,
					serial_no: result.serial_no || null,
					batch_no: result.batch_no || null,
				},
			};
		};

		const from_cache = async () => {
			if (!catalog) return { message: { items: [] } };
			const items = await catalog.search_items({
				pos_profile,
				price_list,
				search_term,
				item_group,
				start,
				page_length,
			});
			return { message: { items: items || [] } };
		};

		return from_memory().then((mem_result) => {
			if (mem_result) return mem_result;
			if (!online) {
				return from_cache().then((result) => {
					const message = me.normalize_items_message(result?.message);
					if (!message.items.length) {
						(nozom_pos.notify || frappe.show_alert)({
							message: __("No cached items available offline."),
							indicator: "orange",
						});
					}
					return { message };
				});
			}
			// Without an exact-scope memory catalog, keep local-first cache paint.
			// Never background-filter from server for unknown barcode text.
			return from_cache().then((local) => {
				const local_message = me.normalize_items_message(local?.message);
				return { message: local_message };
			});
		});
	}

	/**
	 * Apply a successful catalog refresh into the selector once.
	 * Preserves current group/search/cart; invalidates search memo; re-renders once.
	 * If the selected group was deleted, switch safely to All Items.
	 */
	async apply_catalog_refresh_success() {
		const preserved_group = this.item_group || "";
		const preserved_search = this.current_search_term();
		this.invalidate_search_memo();
		await this.load_item_groups();

		const groups = (await this.memory_catalog_ready())
			? window.nozom_pos?.offline?.memory_catalog?.get_groups?.() || []
			: [];
		const group_names = new Set(
			(groups || []).map((g) => String(g.name || g || "").trim()).filter(Boolean)
		);
		let next_group = preserved_group;
		if (preserved_group && !group_names.has(preserved_group)) {
			next_group = "";
		}
		this.item_group = next_group;
		this.set_item_selector_filter_label?.(next_group || "");

		// Restore active group button highlight.
		if (this.$item_group_column?.length) {
			this.$item_group_column.find(".item-group-btn").removeClass("active");
			if (!next_group) {
				this.$item_group_column.find(".item-group-btn").first().addClass("active");
			} else {
				this.$item_group_column
					.find(".item-group-btn")
					.filter(function () {
						return $(this).text().trim() === next_group;
					})
					.first()
					.addClass("active");
			}
		}

		const token = this.next_items_request_token();
		const response = await this.get_items({
			search_term: preserved_search,
			request_token: token,
		});
		if (!this.is_current_items_request(token)) return;
		const message = this.normalize_items_message(response?.message);
		this.render_item_list(message.items);
	}

	stable_sort_items(items) {
		return [...(items || [])].sort((a, b) => {
			const code = String(a.item_code || "").localeCompare(String(b.item_code || ""), undefined, {
				numeric: true,
				sensitivity: "base",
			});
			if (code !== 0) return code;
			return String(a.item_name || "").localeCompare(String(b.item_name || ""), undefined, {
				sensitivity: "base",
			});
		});
	}

	item_list_signature(items) {
		return erpnext.PointOfSale.item_selector_helpers.item_list_signature(items);
	}

	render_item_list(items, { only_if_changed = false } = {}) {
		const sorted = this.stable_sort_items(items || []);
		const signature = this.item_list_signature(sorted);
		if (only_if_changed && signature && signature === this._item_list_signature) {
			return;
		}
		this._item_list_signature = signature;
		this.items = sorted;

		this.$items_container.html("");

		if (!sorted.length) {
			this.set_items_not_found_banner();
			return;
		}

		if (this.$items_container.hasClass("items-not-found")) {
			this.$items_container.removeClass("items-not-found");
			this.$items_container.addClass(this.item_display_class);
		}



		sorted.forEach((item) => {
			const item_html = this.get_item_html(item);
			this.$items_container.append(item_html);
		});
	}

	set_items_not_found_banner() {
		this.$items_container.removeClass(this.item_display_class);
		this.$items_container.addClass("items-not-found");
		this.$items_container.html(__("Items not found."));
	}

	render_item_list_column_header() {
		return `<div class="list-column">
			<div class="column-name">Name</div>
			<div class="column-price">Price</div>
			<div class="column-uom">UOM</div>
			<div class="column-qty-available">Quantity Available</div>
		</div>`;
	}

	get_item_html(item) {
		const me = this;
		// eslint-disable-next-line no-unused-vars
		let { item_image, serial_no, batch_no, barcode, actual_qty, uom, price_list_rate } = item;
		try {
			const vol = window.nozom_pos?.offline?.volatile_stock?.get?.(item.item_code, {
				pos_profile: this.pos_profile || window.cur_pos?.pos_profile,
				warehouse: window.cur_pos?.settings?.warehouse,
				company: window.cur_pos?.company,
			});
			if (vol) {
				const cf = flt(item.conversion_factor) > 0 ? flt(item.conversion_factor) : 1;
				const stock = vol.is_estimated ? vol.estimated_qty : vol.server_actual_qty;
				actual_qty = flt(stock / cf);
				item._stock_status = vol.is_stale ? "stale" : vol.is_estimated ? "estimated" : "confirmed";
			}
		} catch (e) {
			/* volatile overlay is best-effort */
		}
		const precision = flt(price_list_rate, 2) % 1 != 0 ? 2 : 0;
		let indicator_color;
		let qty_to_display = actual_qty;

		if (item.is_stock_item) {
			indicator_color = actual_qty > 10 ? "green" : actual_qty <= 0 ? "red" : "orange";

			if (Math.round(qty_to_display) > 999) {
				qty_to_display = Math.round(qty_to_display) / 1000;
				qty_to_display = qty_to_display.toFixed(1) + "K";
			}
		} else {
			indicator_color = "";
			qty_to_display = "";
		}

		function get_item_image_html() {
			if (me.hide_images) return "";
			if (item_image) {
				return `<div class="item-qty-pill">
							<span class="indicator-pill whitespace-nowrap ${indicator_color}">${qty_to_display}</span>
						</div>
						<div class="item-display">
							<img
								onerror="cur_pos.item_selector.handle_broken_image(this)"
								class="item-img" src="${item_image}"
								alt="${item.item_name}"
								style="height: 90px; object-fit: cover; width: 100%;"
							>
						</div>`;
			} else {
				return `<div class="item-qty-pill">
							<span class="indicator-pill whitespace-nowrap ${indicator_color}">${qty_to_display}</span>
						</div>
						<div class="item-display abbr">${frappe.get_abbr(item.item_name)}</div>`;
			}
		}

		return `<div class="item-wrapper"
				data-item-code="${escape(item.item_code || "")}"
				data-serial-no="${escape(serial_no || "")}"
				data-batch-no="${escape(batch_no || "")}"
				data-uom="${escape(uom || "")}"
				data-rate="${escape(price_list_rate || 0)}"
				data-stock-uom="${escape(item.stock_uom || "")}"
				data-has-serial="${cint(item.has_serial_no)}"
				data-has-batch="${cint(item.has_batch_no)}"
				title="${frappe.utils.escape_html(item.item_name || item.item_code || "")}">

				${get_item_image_html()}

				<div class="item-detail">
					<div class="item-name">
						${!me.hide_images ? frappe.ellipsis(item.item_name, 18) : item.item_name}
					</div>
					${
						!me.hide_images
							? `<div class="item-rate">
								${format_currency(price_list_rate, item.currency, precision) || 0} / ${uom}
							</div>`
							: `
							<div class="item-rate nozom-text-card-price" dir="ltr">
        ${format_currency(price_list_rate, item.currency, precision) || 0}
        / ${frappe.utils.escape_html(String(uom || ""))}
    </div>
							`
					}
				</div>
			</div>`;
	}

	handle_broken_image($img) {
		const item_abbr = $($img).attr("alt");
		$($img).parent().replaceWith(`<div class="item-display abbr">${item_abbr}</div>`);
	}

	make_search_bar() {
		const me = this;
		this.$component.find(".search-field").html("");
		this.$component.find(".item-group-field").html("");

		this.search_field = frappe.ui.form.make_control({
			df: {
				label: __("Search"),
				fieldtype: "Data",
				placeholder: __("Search by item code, serial number or barcode"),
			},
			parent: this.$component.find(".search-field"),
			render_input: true,
		});
		this.item_group_field = frappe.ui.form.make_control({
			df: {
				label: __("Item Group"),
				fieldtype: "Link",
				options: "Item Group",
				placeholder: __("Select item group"),
				only_select: true,
				onchange: function () {
					me.item_group = this.value;
					!me.item_group && (me.item_group = me.parent_item_group);
					me.invalidate_search_memo();
					me.filter_items({
						search_term: me.current_search_term(),
						allow_auto_add: false,
					});
					me.set_item_selector_filter_label(this.value);
				},
				get_query: function () {
					return {
						query: "erpnext.selling.page.point_of_sale.point_of_sale.item_group_query",
						filters: {
							pos_profile: me.pos_profile,
						},
					};
				},
			},
			parent: this.$component.find(".item-group-field"),
			render_input: true,
		});
		this.search_field.toggle_label(false);
		this.item_group_field.toggle_label(false);

		$(this.item_group_field.awesomplete.ul).css("min-width", "unset");

		this.hide_open_link_btn();
		this.attach_clear_btn();
	}

	set_item_selector_filter_label(value) {
		// Group title header removed — Item Group column remains the filter UI.
	}

	hide_open_link_btn() {
		$(this.item_group_field.$wrapper.find(".btn-open")).css("display", "none");
	}

	attach_clear_btn() {
		this.search_field.$wrapper.find(".control-input").append(
			`<span class="link-btn">
				<a class="btn-open no-decoration" title="${__("Clear")}">
					${frappe.utils.icon("close", "sm")}
				</a>
			</span>`
		);

		this.item_group_field.$wrapper.find(".link-btn").append(
			`<a class="btn-clear" tabindex="-1" style="display: inline-block;" title="${__("Clear Link")}">
				${frappe.utils.icon("close", "xs", "es-icon")}
			</a>`
		);

		this.$clear_search_btn = this.search_field.$wrapper.find(".link-btn");
		this.$clear_item_group_btn = this.item_group_field.$wrapper.find(".btn-clear");

		this.$clear_search_btn.on("click", "a", () => {
			this.set_search_value("");
			this.search_field.set_focus();
		});

		this.$clear_item_group_btn.on("click", () => {
			$(this.item_group_field.$input[0]).val("").trigger("input");
			this.item_group_field.set_focus();
		});
	}

	set_search_value(value) {
		$(this.search_field.$input[0]).val(value).trigger("input");
	}

	bind_events() {
		const me = this;
		window.onScan = onScan;

		onScan.decodeKeyEvent = function (oEvent) {
			var iCode = this._getNormalizedKeyNum(oEvent);
			switch (true) {
				case iCode >= 48 && iCode <= 90: // numbers and letters
				case iCode >= 106 && iCode <= 111: // operations on numeric keypad (+, -, etc.)
				case (iCode >= 160 && iCode <= 164) || iCode == 170: // ^ ! # $ *
				case iCode >= 186 && iCode <= 194: // (; = , - . / `)
				case iCode >= 219 && iCode <= 222: // ([ \ ] ')
				case iCode == 32: // spacebar
					if (oEvent.key !== undefined && oEvent.key !== "") {
						return oEvent.key;
					}

					var sDecoded = String.fromCharCode(iCode);
					switch (oEvent.shiftKey) {
						case false:
							sDecoded = sDecoded.toLowerCase();
							break;
						case true:
							sDecoded = sDecoded.toUpperCase();
							break;
					}
					return sDecoded;
				case iCode >= 96 && iCode <= 105: // numbers on numeric keypad
					return 0 + (iCode - 96);
			}
			return "";
		};

		const scanner_options = {
			onScan: (sScancode) => {
				if (
					this.$component?.[0]?.isConnected &&
					this.$component.is(":visible") &&
					this.handle_scale_scan(sScancode)
				) return;
				if (
					this.search_field &&
					this.$component?.[0]?.isConnected &&
					this.$component.is(":visible")
				) {
					this.search_field.set_focus();
					this.set_search_value(sScancode);
					this.barcode_scanned = true;
				}
			},
		};

		if (onScan.isAttachedTo(document)) {
			onScan.setOptions(document, scanner_options);
		} else {
			onScan.attachTo(document, scanner_options);
		}

		this.$component.on("click", ".item-wrapper", function () {
			const $item = $(this);
			const item_code = unescape($item.attr("data-item-code"));
			let batch_no = unescape($item.attr("data-batch-no") || "");
			let serial_no = unescape($item.attr("data-serial-no") || "");
			let uom = unescape($item.attr("data-uom") || "");
			let rate = unescape($item.attr("data-rate") || "");
			let stock_uom = unescape($item.attr("data-stock-uom") || "");
			const has_serial_no = cint($item.attr("data-has-serial"));
			const has_batch_no = cint($item.attr("data-has-batch"));

			const scrub = (v) =>
				!v || v === "undefined" || v === "null" || v === "None" ? undefined : v;

			batch_no = scrub(batch_no);
			serial_no = scrub(serial_no);
			uom = scrub(uom);
			rate = scrub(rate);
			stock_uom = scrub(stock_uom);

			me.events.item_selected({
				field: "qty",
				value: "+1",
				item: {
					item_code,
					batch_no,
					serial_no,
					uom,
					rate,
					stock_uom,
					has_serial_no,
					has_batch_no,
				},
			});
		});

		this.search_field.$input.on("input", (e) => {
			clearTimeout(this.last_search);
			this.last_search = setTimeout(() => {
				const search_term = e.target.value;
				this.filter_items({ search_term });
			}, 300);

			this.$clear_search_btn.toggle(Boolean(this.search_field.$input.val()));
		});

		this.search_field.$input.on("focus", () => {
			this.$clear_search_btn.toggle(Boolean(this.search_field.$input.val()));
		});
	}

	attach_shortcuts() {
		const ctrl_label = frappe.utils.is_mac() ? "⌘" : "Ctrl";
		this.search_field.parent.attr("title", `${ctrl_label}+I`);
		frappe.ui.keys.add_shortcut({
			shortcut: "ctrl+i",
			action: () => this.search_field.set_focus(),
			condition: () => this.$component.is(":visible"),
			description: __("Focus on search input"),
			ignore_inputs: true,
			page: cur_page.page.page,
		});
		this.item_group_field.parent.attr("title", `${ctrl_label}+G`);
		frappe.ui.keys.add_shortcut({
			shortcut: "ctrl+g",
			action: () => this.item_group_field.set_focus(),
			condition: () => this.$component.is(":visible"),
			description: __("Focus on Item Group filter"),
			ignore_inputs: true,
			page: cur_page.page.page,
		});

		// for selecting the last filtered item on search
		frappe.ui.keys.on("enter", () => {
			if (this._scale_pending) return;

			if (
				this.$component.is(":visible") &&
				this.handle_scale_scan(
					this.search_field.get_value()
				)
			) {
				return;
			}

			const selector_is_visible = this.$component.is(":visible");
			if (!selector_is_visible || this.search_field.get_value() === "") return;

			if (this.items.length == 1) {
				this.$items_container.find(".item-wrapper").click();
				frappe.utils.play_sound("submit");
				this.set_search_value("");
			} else if (this.items.length == 0 && this.barcode_scanned) {
				// only show alert of barcode is scanned and enter is pressed
				frappe.show_alert({
					message: __("No items found. Scan barcode again."),
					indicator: "orange",
				});
				frappe.utils.play_sound("error");
				this.barcode_scanned = false;
				this.set_search_value("");
			}
		});
	}


	get_scale_rules() {
		const settings = window.cur_pos?.settings || this.scale_settings || {};
		if (!cint(settings.scale_barcode_enabled)) return [];
		return Array.isArray(settings.scale_barcode_rules)
			? settings.scale_barcode_rules : [];
	}

	is_scale_candidate(raw) {
		const code = String(raw || "").trim();
		return this.get_scale_rules().some((rule) =>
			String(rule.prefix || "") &&
			code.startsWith(String(rule.prefix)) &&
			code.length === cint(rule.length)
		);
	}

	handle_scale_scan(raw) {
		const code = String(raw || "").trim();
		if (!this.is_scale_candidate(code)) return false;

		clearTimeout(this.last_search);
		this.next_items_request_token();
		this.barcode_scanned = false;
		this._scale_pending += 1;

		if (this.search_field?.$input) {
			this.search_field.$input.val("");
		}
		this.$clear_search_btn?.toggle?.(false);

		const controller = window.cur_pos;
		const invoice = this.events.get_frm?.()?.doc;

		this._scale_scan_queue = this._scale_scan_queue
			.then(async () => {
				if (
					controller !== window.cur_pos ||
					invoice !== this.events.get_frm?.()?.doc
				) {
					throw new Error(__("Invoice changed. Scan again."));
				}
				await this.add_scale_barcode(code);
			})
			.catch((error) => {
				frappe.show_alert({
					message: error.message || __("Scale barcode rejected."),
					indicator: "red",
				});
				frappe.utils.play_sound("error");
			})
			.finally(() => {
				this._scale_pending -= 1;
			});

		return true;
	}

	async add_scale_barcode(code) {
		const parse = window.nozom_core?.commerce?.parse_scale_barcode;

		if (typeof parse !== "function") {
			throw new Error(__("Scale barcode engine is unavailable."));
		}

		const rules = this.get_scale_rules();
		const matches = rules.filter((rule) =>
			String(rule.prefix || "") &&
			code.startsWith(String(rule.prefix)) &&
			code.length === cint(rule.length)
		);

		if (matches.length !== 1) {
			throw new Error(__("Ambiguous scale barcode rule."));
		}

		// Use shared Core barcode parsing, matching Market.
		const parsed = parse(code, matches);

		if (!parsed || !Number.isFinite(parsed.value) || parsed.value <= 0) {
			throw new Error(__("Invalid scale barcode value."));
		}

		if (!["weight", "price"].includes(parsed.value_type)) {
			throw new Error(__("Unsupported scale barcode value type."));
		}

		if (!(await this.memory_catalog_ready())) {
			throw new Error(__("Item catalog is not ready. Refresh and scan again."));
		}

		const mem = window.nozom_pos?.offline?.memory_catalog;
		const method = String(parsed.item_id_method || "").toLowerCase();
		const hint = String(parsed.item_code_hint || "");
		let item = null;

		if (method === "item code") {
			item = mem.get_item(hint);
		} else if (method === "barcode" || method === "item barcode") {
			const result = mem.lookup_barcode(hint);
			if (result?.status === "exact") item = result.item;
		} else {
			throw new Error(__("Unsupported scale item identification method."));
		}

		if (!item || !this.can_auto_add_item(item)) {
			throw new Error(__("Scale item or selling price is unavailable."));
		}

		if (cint(item.has_serial_no) || cint(item.has_batch_no)) {
			throw new Error(__("Serial or batch item requires manual selection."));
		}

		const kg = ["kg", "kilogram", "kilograms", "كجم", "كيلو", "كيلوجرام", "كيلو جرام", "كيلوغرام"];
		const uom = String(item.uom || "").trim().toLowerCase();

		if (!kg.includes(uom)) {
			throw new Error(__("Scale item must use kilogram selling UOM."));
		}

		if (!Number.isFinite(Number(item.conversion_factor)) ||
			Number(item.conversion_factor) <= 0) {
			throw new Error(__("Invalid item UOM conversion."));
		}

		const controller = window.cur_pos;

		if (!controller?.on_cart_update) {
			throw new Error(__("POS cart is unavailable."));
		}

		let quantity = parsed.value;

		if (parsed.value_type === "price") {
			if (parsed.price_tax_mode !== "Tax Exclusive") {
				throw new Error(__("Tax inclusive scale price requires validation."));
			}

			const rate = Number(item.price_list_rate);

			if (!Number.isFinite(rate) || rate <= 0) {
				throw new Error(__("Invalid scale item selling price."));
			}

			quantity = parsed.value / rate;

			if (!Number.isFinite(quantity) || quantity <= 0) {
				throw new Error(__("Invalid calculated scale quantity."));
			}
		}

		await controller.on_cart_update({
			field: "qty",
			value: quantity,
			qty_operation: "increment",
			item: {
				...item,
				rate: item.price_list_rate,
			},
		});
	}

	can_auto_add_item(item, { barcode_status = null, serial_no = null, batch_no = null } = {}) {
		if (!item) return false;
		if (barcode_status === "ambiguous") return false;
		if (barcode_status === "unknown") return false;
		if (barcode_status === "conversion_missing") return false;
		if (barcode_status === "missing_price") return false;
		if (item.conversion_missing) return false;
		if (item.price_list_rate == null) return false;
		if (!item.uom) return false;
		// Serial / batch require online resolution; never silent offline auto-add.
		if (cint(item.has_serial_no) || cint(item.has_batch_no) || serial_no || batch_no) {
			const online =
				!window.nozom_pos?.offline?.network || nozom_pos.offline.network.is_online();
			if (!online) return false;
			// Keep online serial/batch resolution path — auto-add only when already resolved.
			if (cint(item.has_serial_no) && !serial_no) return false;
			if (cint(item.has_batch_no) && !batch_no) return false;
		}
		return true;
	}

	filter_items({ search_term = "", allow_auto_add = true } = {}) {
		const token = this.next_items_request_token();
		this.start_item_loading_animation();

		const selling_price_list =
			this.events.get_frm()?.doc?.selling_price_list || this.price_list || "";
		const helpers = erpnext.PointOfSale.item_selector_helpers;
		const barcode_mode = Boolean(this.barcode_scanned);
		const raw_search = search_term;

		if (search_term && !barcode_mode) {
			search_term = search_term.toLowerCase();

			this.search_index = this.search_index || {};
			const memo_key = helpers.search_memo_key({
				pos_profile: this.pos_profile,
				price_list: selling_price_list,
				item_group: this.item_group || "",
				search_term,
			});
			if (this.search_index[memo_key]) {
				if (!this.is_current_items_request(token)) return;
				const items = this.search_index[memo_key];
				this.items = items;
				this.render_item_list(items);
				if (
					allow_auto_add &&
					this.auto_add_item &&
					this.search_field?.$input?.[0]?.value &&
					this.items.length == 1 &&
					this.can_auto_add_item(this.items[0])
				) {
					this.add_filtered_item_to_cart();
				}
				this.stop_item_loading_animation();
				return;
			}
		}

		this.get_items({
			search_term: barcode_mode ? raw_search : search_term,
			request_token: token,
			barcode_mode,
		})
			.then((response) => {
				if (!this.is_current_items_request(token)) return;

				const message = this.normalize_items_message(response?.message);
				const { items, serial_no, batch_no, barcode, barcode_status } = message;

				if (search_term && !barcode && !barcode_mode) {
					const memo_key = helpers.search_memo_key({
						pos_profile: this.pos_profile,
						price_list: selling_price_list,
						item_group: this.item_group || "",
						search_term,
					});
					this.search_index[memo_key] = items;
				}

				this.items = items;
				this.render_item_list(items);

				if (barcode_status === "ambiguous") {
					(nozom_pos.notify || frappe.show_alert)({
						message: __("Ambiguous barcode — select the correct item/UOM."),
						indicator: "orange",
					});
				} else if (barcode_status === "missing_price" || barcode_status === "conversion_missing") {
					(nozom_pos.notify || frappe.show_alert)({
						message: __("Item found but price/UOM conversion is incomplete."),
						indicator: "orange",
					});
				} else if (
					allow_auto_add &&
					this.auto_add_item &&
					this.search_field?.$input?.[0]?.value &&
					this.items.length == 1 &&
					this.can_auto_add_item(this.items[0], {
						barcode_status,
						serial_no,
						batch_no,
					})
				) {
					this.add_filtered_item_to_cart();
				}
			})
			.finally(() => {
				if (!this.is_current_items_request(token)) return;
				this.stop_item_loading_animation();
			});
	}

	start_item_loading_animation() {
		this.$items_container.addClass("is-loading");
	}

	stop_item_loading_animation() {
		this.$items_container.removeClass("is-loading");
	}

	add_filtered_item_to_cart() {
		this.$items_container.find(".item-wrapper").click();
		this.set_search_value("");
	}

	refresh_i18n_labels() {
		const T = nozom_pos.t || __;
		if (this.search_field?.df) {
			const ph = T("Search by item code, serial number or barcode");
			this.search_field.df.placeholder = ph;
			this.search_field.df.label = T("Search");
			this.search_field.refresh?.();
			this.search_field.$input?.attr("placeholder", ph);
		}
		if (this.item_group_field?.df) {
			const ph = T("Select item group");
			this.item_group_field.df.placeholder = ph;
			this.item_group_field.df.label = T("Item Group");
			this.item_group_field.refresh?.();
			this.item_group_field.$input?.attr("placeholder", ph);
		}
		this.$clear_search_btn?.find("a")?.attr("title", T("Clear"));
		this.$clear_item_group_btn?.attr("title", T("Clear Link"));
	}

	toggle_component(show) {
		// Do NOT call set_search_value("") here — it triggers input → filter_items →
		// full item reload/reorder every time the cashier screen is shown.
		this.$component.css("display", show ? "flex" : "none");
		if (!show) {
			const input = this.search_field?.$input?.[0];
			if (input && input.value) {
				input.value = "";
				this.$clear_search_btn?.toggle?.(false);
			}
			this.barcode_scanned = false;
		}
	}
};

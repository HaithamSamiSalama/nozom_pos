frappe.provide("nozom_pos.offline");

/**
 * Compact top-bar status — LEFT side:
 * NOZOM POS | Online/Offline | Synced/Pending | Refresh Items
 *
 * Action buttons (Sync Queue, Fullscreen, Close, Recent Orders) live in
 * page standard-actions on the RIGHT via pos_controller.prepare_btns.
 */
nozom_pos.offline.status_ui = (() => {
	let $bar = null;
	let page_ref = null;
	let refresh_in_flight = false;
	let state = {
		online: true,
		checking: false,
		queued: 0,
		failed: 0,
		syncing: 0,
		conflicts: 0,
		cache_items: 0,
		cart_saved: false,
		terminal_id: "",
		message: "",
		catalog_refreshing: false,
		catalog_progress_text: "",
		catalog_last_success_at: "",
		offline_readiness: "",
		offline_readiness_message: "",
		offline_readiness_detail: "",
	};

	function fullscreen_element() {
		return (
			document.fullscreenElement ||
			document.webkitFullscreenElement ||
			document.mozFullScreenElement ||
			document.msFullscreenElement ||
			null
		);
	}

	function is_fullscreen() {
		return Boolean(fullscreen_element());
	}

	function request_fullscreen(el) {
		const target = el || document.documentElement;
		const req =
			target.requestFullscreen ||
			target.webkitRequestFullscreen ||
			target.mozRequestFullScreen ||
			target.msRequestFullscreen;
		if (!req) return Promise.reject(new Error("Fullscreen API unavailable"));
		return Promise.resolve(req.call(target));
	}

	function exit_fullscreen() {
		const exit =
			document.exitFullscreen ||
			document.webkitExitFullscreen ||
			document.mozCancelFullScreen ||
			document.msExitFullscreen;
		if (!exit) return Promise.reject(new Error("Fullscreen exit unavailable"));
		return Promise.resolve(exit.call(document));
	}

	function update_fullscreen_btn($btn) {
		const $target = $btn?.length ? $btn : $(".nozom-fullscreen-btn");
		if (!$target.length) return;
		const active = is_fullscreen();
		$target.toggleClass("is-active", active);
		$target.attr("aria-pressed", active ? "true" : "false");
		$target.find(".nozom-fullscreen-label").text(active ? __("Restore") : __("Fullscreen"));
		if (!$target.find(".nozom-fullscreen-label").length) {
			$target.text(active ? __("Restore") : __("Fullscreen"));
		}
	}

	async function toggle_fullscreen() {
		try {
			if (is_fullscreen()) {
				await exit_fullscreen();
			} else {
				await request_fullscreen(document.documentElement);
			}
		} catch (e) {
			console.warn("NOZOM POS fullscreen:", e);
			(nozom_pos.notify || frappe.show_alert)({
				message: __("Fullscreen requires a user gesture in this browser."),
				indicator: "orange",
			});
		} finally {
			update_fullscreen_btn();
		}
	}

	function bind_fullscreen_events() {
		if (window.__nozom_fs_bound) return;
		window.__nozom_fs_bound = true;
		["fullscreenchange", "webkitfullscreenchange", "mozfullscreenchange", "MSFullscreenChange"].forEach(
			(evt) => {
				document.addEventListener(evt, () => update_fullscreen_btn());
			}
		);
	}

	function bind_fullscreen_button($btn) {
		bind_fullscreen_events();
		update_fullscreen_btn($btn);
	}

	function open_queue() {
		nozom_pos.offline?.conflict_ui?.open?.();
	}

	function format_catalog_timestamp(iso) {
		if (!iso) return "";
		try {
			const d = new Date(iso);
			if (Number.isNaN(d.getTime())) return String(iso);
			// Hover tooltip: date + hour + minute (Asia/Dubai local when browser is set).
			const pad = (n) => String(n).padStart(2, "0");
			return `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()} ${pad(
				d.getHours()
			)}:${pad(d.getMinutes())}`;
		} catch (e) {
			return String(iso);
		}
	}

	function compact_check_icon() {
        return `<svg viewBox="0 0 24 24"
            class="nozom-status-check-svg"
            aria-hidden="true">
            <circle cx="12" cy="12" r="11"
                fill="currentColor"/>
            <path d="M6.8 12 L10.3 15.5 L17.4 8.4"
                fill="none" stroke="#fff"
                stroke-width="2.2"
                stroke-linecap="round"
                stroke-linejoin="round"/>
        </svg>`;
    }

    function readiness_icon(kind) {
        if (kind === "ready") return compact_check_icon();
		const icon = frappe.utils?.icon;
		if (!icon) return "";
		if (kind === "preparing") return icon("es-solid-alert-circle", "sm");
		return icon("es-solid-close-circle", "sm");
	}

	async function load_catalog_timestamp() {
		try {
			const controller = window.cur_pos;
			if (!controller?.pos_profile) return;
			const catalog = nozom_pos.offline.catalog;
			const snap = nozom_pos.offline.catalog_snapshot;
			if (!catalog?.resolve_scope_key || !snap?.get_active_meta) return;
			const { scope } = await catalog.resolve_scope_key({
				pos_profile: controller.pos_profile,
				price_list:
					controller.settings?.selling_price_list ||
					controller.frm?.doc?.selling_price_list ||
					"",
				warehouse: controller.settings?.warehouse || controller.frm?.doc?.set_warehouse || "",
				company: controller.company || controller.settings?.company || "",
			});
			const meta = await snap.get_active_meta(scope);
			state.catalog_last_success_at = meta?.last_successful_sync_at || "";
		} catch (e) {
			/* ignore timestamp load errors */
		}
	}


	function bind_refresh_button($root) {
		const $btn = $root.find(".nozom-refresh-items-btn");
		if ($btn.length && !$btn.data("nozom-bound")) {
			$btn.data("nozom-bound", 1);
			$btn.on("click", (e) => {
				e.preventDefault();
				e.stopPropagation();
				trigger_refresh_items();
			});
		}
	}

	async function trigger_refresh_items() {
		if (refresh_in_flight || state.catalog_refreshing) return;
		const online = !nozom_pos.offline.network || nozom_pos.offline.network.is_online();
		if (!online) {
			(nozom_pos.notify || frappe.show_alert)({
				message: __("Refresh Items is unavailable offline."),
				indicator: "orange",
			});
			return;
		}
		const controller = window.cur_pos;
		if (!controller) return;
		const preload = nozom_pos.offline.preload;
		if (!preload?.refresh_items_catalog) return;

		refresh_in_flight = true;
		state.catalog_refreshing = true;
		state.catalog_progress_text = __("Updating items…");
		render();

		const previous_ts = state.catalog_last_success_at;
		try {
			const outcome = await preload.refresh_items_catalog(controller, {
				on_progress: (p) => {
					const received = cint(p?.received);
					const total = cint(p?.total);
					if (total > 0) {
						state.catalog_progress_text = __("Updating items… {0}/{1}", [
							received,
							total,
						]);
					} else {
						state.catalog_progress_text = __("Updating items…");
					}
					render();
				},
				on_success: async () => {
					const selector = controller.item_selector;
					if (selector?.apply_catalog_refresh_success) {
						await selector.apply_catalog_refresh_success();
					}
				},
			});

			if (outcome?.ok) {
				await load_catalog_timestamp();
				if (!state.catalog_last_success_at && outcome.last_successful_sync_at) {
					state.catalog_last_success_at = outcome.last_successful_sync_at;
				}
				(nozom_pos.notify || frappe.show_alert)({
					message: __("Items updated successfully"),
					indicator: "green",
				});
			} else if (outcome?.skipped) {
				state.catalog_last_success_at = previous_ts;
				(nozom_pos.notify || frappe.show_alert)({
					message: __("Refresh Items is unavailable offline."),
					indicator: "orange",
				});
			} else {
				state.catalog_last_success_at = previous_ts;
				(nozom_pos.notify || frappe.show_alert)({
					message: __("Could not refresh items. Previous catalog kept."),
					indicator: "red",
				});
			}
		} catch (e) {
			state.catalog_last_success_at = previous_ts;
			(nozom_pos.notify || frappe.show_alert)({
				message: __("Could not refresh items. Previous catalog kept."),
				indicator: "red",
			});
			console.warn("NOZOM POS refresh items failed:", e);
		} finally {
			refresh_in_flight = false;
			state.catalog_refreshing = false;
			state.catalog_progress_text = "";
			render();
		}
	}

	function ensure_bar(page, $fallback_wrapper) {
		page_ref = page || page_ref;

		if ($bar && $bar.length && $bar.closest("body").length) {
			bind_refresh_button($bar);
			return $bar;
		}

		$(".nozom-pos-topbar, .nozom-pos-sync-status").remove();

		const html = `
			<div class="nozom-pos-topbar" role="status" aria-live="polite">
				<img
					src="/assets/nozom_pos/images/nozom-logo.png"
					class="nozom-pos-topbar__logo"
					alt=""
					aria-hidden="true"
				>
				<div class="nozom-pos-topbar__brand">${frappe.utils.escape_html(
					nozom_pos.PAGE_TITLE || "NOZOM POS"
				)}</div>
				<div class="nozom-pos-topbar__pills">
					<span class="nozom-pill nozom-pill-conn">
						<span class="nozom-pill-dot"></span>
						<span class="nozom-pill-conn-text"></span>
					</span>
					<span class="nozom-pill nozom-pill-offline-ready is-compact" title="" role="img" aria-label="">
						<span class="nozom-pill-offline-ready-icon" aria-hidden="true"></span>
						<span class="nozom-pill-offline-ready-text sr-only"></span>
					</span>
					<span class="nozom-pill nozom-pill-sync"></span>
					<button type="button" class="nozom-refresh-items-btn" aria-label="${__(
						"Refresh Items"
					)}">
						<span class="nozom-refresh-items-icon" aria-hidden="true">${frappe.utils.icon(
							"refresh",
							"sm"
						)}</span>

						<span class="nozom-refresh-items-meta" hidden></span>
					</button>
				</div>
			</div>
		`;

		const $page_head = page_ref?.wrapper
			? $(page_ref.wrapper).find(".page-head .page-head-content").first()
			: $();

		if ($page_head.length) {
			$page_head.prepend(html);
			$bar = $page_head.find(".nozom-pos-topbar");
		} else if ($fallback_wrapper?.length) {
			$fallback_wrapper.prepend(html);
			$bar = $fallback_wrapper.find(".nozom-pos-topbar");
		} else {
			$("body").prepend(html);
			$bar = $(".nozom-pos-topbar").first();
		}

		bind_fullscreen_events();
		update_fullscreen_btn();
		bind_refresh_button($bar);
		nozom_pos.set_brand_page_title?.(page_ref);
		nozom_pos.lock_brand_translations?.();
		nozom_pos.i18n?.apply_direction?.(nozom_pos.i18n.get());
		load_catalog_timestamp().then(() => render());
		return $bar;
	}


	let menu_timer = null;
    let menu_observer = null;
    let menu_observed_head = null;
    let menu_update_scheduled = false;
    // NOZOM MENU LANGUAGE LIFECYCLE FIX

	function mount_compact_menu() {
		const $head = $bar?.closest(".page-head-content");
		if (!$head?.length) return;

		const $actions = $head.find(".standard-actions").first();
		if (!$actions.length) return;

		let $menu = $actions.children(".nozom-action-menu");

		if (!$menu.length) {
			$menu = $(`
				<div class="nozom-action-menu">
					<button type="button"
						class="nozom-menu-toggle"
						aria-expanded="false"
						aria-label="Menu">
						<svg viewBox="0 0 24 24" width="23" height="23"
							fill="none" stroke="currentColor"
							stroke-width="2" stroke-linecap="round">
							<path d="M4 6h16M4 12h16M4 18h16"/>
						</svg>
						<span class="nozom-menu-count" hidden>0</span>
					</button>
					<div class="nozom-menu-clock" dir="ltr">
						<strong class="nozom-clock-time"></strong>
						<span class="nozom-clock-date"></span>
					</div>
					<button type="button"
        class="nozom-close-recent-orders"
        hidden
        aria-label="Close Recent Orders">
        <span aria-hidden="true">×</span>
        <span class="nozom-close-recent-label"></span>
    </button>
    <div class="nozom-menu-dropdown" hidden></div>
				</div>
			`);

			$actions.prepend($menu);

			const close = () => {
				$menu.find(".nozom-menu-dropdown").prop("hidden", true);
				$menu.find(".nozom-menu-toggle")
					.attr("aria-expanded", "false");
			};

			$menu.find(".nozom-menu-toggle").on("click", function(e) {
				e.preventDefault();
				e.stopPropagation();

				const $panel = $menu.find(".nozom-menu-dropdown");
				const open = $panel.prop("hidden");

				$panel.prop("hidden", !open);
				$(this).attr("aria-expanded", String(open));
			});

			$(document)
				.off(".nozom_compact_menu")
				.on("click.nozom_compact_menu", function(e) {
					if (!$(e.target).closest(".nozom-action-menu").length) {
						close();
					}
				})
				.on("keydown.nozom_compact_menu", function(e) {
					if (e.key === "Escape") close();
				});

			$menu.on("click", ".nozom-menu-entry", function() {

                if (!$(this).hasClass("nz11-history-menu")) {
                    nozom_pos.closing_history?.close?.();
                }
                close();

                if ($(this).css("order") === "4") {
                    [100, 350, 800].forEach(delay =>
                        setTimeout(mount_compact_menu, delay)
                    );
                }
            });
		}

		if (menu_observed_head !== $head[0]) {
            menu_observer?.disconnect();
            menu_observed_head = $head[0];

            menu_observer = new MutationObserver((records) => {
                const relevant = records.some((record) =>
                    !$(record.target).closest(
                        ".nozom-action-menu, .nozom-pos-topbar"
                    ).length
                );

                if (!relevant || menu_update_scheduled) return;

                menu_update_scheduled = true;
                requestAnimationFrame(() => {
                    menu_update_scheduled = false;
                    mount_compact_menu();
                });
            });

            menu_observer.observe($head[0], {
                childList: true,
                subtree: true
            });
        }

        const $panel = $menu.find(".nozom-menu-dropdown");

        const entries = [
			{
				selector: ".nozom-home-btn",
				en: "Home", ar: "الصفحة الرئيسية"
			},
			{
				selector: ".nozom-recent-orders-btn",
				en: "Recent Orders", ar: "الطلبات الأخيرة"
			},
			{
				selector: ".nozom-sync-queue-btn",
				en: "Sync Queue", ar: "قائمة المزامنة"
			},
			{
				selector: ".nozom-fullscreen-btn",
				en: "Fullscreen", ar: "ملء الشاشة"
			},
			{
				selector: ".nozom-language-btn, .nozom-lang-btn, .nozom-lang-toggle",
				en: "Language", ar: "تغيير اللغة"
			},
			{
				selector: ".nozom-close-pos-btn, .nozom-close-period-btn",
				en: "Close Period", ar: "إقفال الفترة"
			}
		];

		const active_lang = String(
            nozom_pos.i18n?.get?.() || ""
        ).toLowerCase();

        const ar = active_lang
            ? active_lang.startsWith("ar")
            : document.documentElement.dir === "rtl";

        $panel.attr("dir", ar ? "rtl" : "ltr");
        $panel[0].style.setProperty(
            "direction", ar ? "rtl" : "ltr", "important"
        );


		// NOZOM STAGE11 CLOSING HISTORY

        let $history = $panel.children(".nz11-history-menu");

        if (!$history.length) {
            $history = $('<button type="button" class="nozom-menu-entry nz11-history-menu"></button>');

            $history.html('<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h7"/></svg>');

            $panel.append($history);

            $history.on("click", () => {
                nozom_pos.closing_history.open(window.cur_pos);
            });
        }

        const historyLabel = ar
            ? "تقارير الإقفالات السابقة"
            : "Previous Closing Reports";

        $history.attr("data-menu-label", historyLabel)
            .attr("aria-label", historyLabel)
            .css("order", "1");

        const claimed = new Set();

		const $toolbar = $head.find(
			"button, a.btn, a.nozom-top-action-btn"
		).filter(function() {
			return !$(this).closest(
				".nozom-pos-topbar, .nozom-menu-toggle"
			).length;
		});

		const identify = ($btn) => {
            // NOZOM EXCLUDE CONTEXTUAL CLOSE BUTTON
            if ($btn.hasClass("nozom-close-recent-orders") || $btn.hasClass("nz11-history-menu")) {
                return null;
            }

			const key = [
				$btn.attr("class"),
				$btn.attr("title"),
				$btn.attr("aria-label"),
				$btn.text()
			].filter(Boolean).join(" ").toLowerCase();

			if (/recent.orders|الطلبات الأخيرة|الطلبات الاخيرة/.test(key))
				return ["Recent Orders", "الطلبات الأخيرة", 1];

			if (/close.pos|close.period|close.shift|إقفال الفترة|اقفال الفترة|إغلاق الفترة/.test(key))
				return ["Close Period", "إقفال الفترة", 5];

			if (/fullscreen|full.screen|ملء الشاشة/.test(key))
				return ["Fullscreen", "ملء الشاشة", 3];

			if (/sync.queue|sync-queue|قائمة المزامنة/.test(key))
				return ["Sync Queue", "قائمة المزامنة", 2];

			if (/language|nozom-lang/.test(key)
				|| /^(EN|AR|عربي|العربي|العربية|English)$/i.test($btn.text().trim()))
				return ["Language", "تغيير اللغة", 4];

			if (/home|nozom-home|الرئيسية/.test(key))
				return ["Home", "الصفحة الرئيسية", 0];

			return null;
		};

		$toolbar.each(function() {
			const $btn = $(this);
			const entry = identify($btn);
			if (!entry || claimed.has(this)) return;

			claimed.add(this);

			$btn.addClass("nozom-menu-entry")
				.attr("data-menu-label", ar ? entry[1] : entry[0])
				.attr("aria-label", ar ? entry[1] : entry[0])
				.css("order", entry[2]);

			$btn.toggleClass("nozom-menu-danger", entry[2] === 5);

			if (!$btn.parent().is($panel)) {
				$btn.appendTo($panel);
			}
		});


        const $recentAnchor = $panel.find(".nozom-recent-orders-btn").first();

        if ($recentAnchor.length && $recentAnchor.next()[0] !== $history[0]) {
            $history.insertAfter($recentAnchor);
        }

        const update_recent_controls = () => {
            const visible = $(".point-of-sale-app > .past-order-list")
                .is(":visible");

            const lang = String(
                nozom_pos.i18n?.get?.() || ""
            ).toLowerCase();

            const arabic = lang
                ? lang.startsWith("ar")
                : document.documentElement.dir === "rtl";

            const label = visible
                ? (arabic
                    ? "إخفاء قائمة الطلبات الأخيرة"
                    : "Hide Recent Orders")
                : (arabic
                    ? "الطلبات الأخيرة"
                    : "Recent Orders");

            const $recent = $panel.find(
                '.nozom-recent-orders-btn'
            );

            $recent.attr("data-menu-label", label)
                .attr("aria-label", label);

            const $close = $menu.find(
                ".nozom-close-recent-orders"
            );

            // Keep the contextual close button beside the clock.
            $close.removeClass("nozom-menu-entry nozom-menu-danger")
                .removeAttr("data-menu-label")
                .css("order", "");

            if (!$close.parent().is($menu)) {
                $close.insertAfter($menu.find(".nozom-menu-clock"));
            }

            const historyVisible = nozom_pos.closing_history?.active?.();

            $close.prop("hidden", !visible && !historyVisible);

            if (historyVisible) {
                $close.attr(
                    "aria-label",
                    arabic ? "إغلاق تقارير الإقفالات" : "Close Closing Reports"
                );
            } else {
                $close.attr(
                    "aria-label",
                    arabic ? "إغلاق الطلبات الأخيرة" : "Close Recent Orders"
                );
            }

            $close.find(".nozom-close-recent-label")
                .text(arabic ? "إغلاق" : "Close");

            $close.attr(
                "title",
                arabic ? "إخفاء قائمة الطلبات الأخيرة"
                    : "Hide Recent Orders"
            );

            if (!$close.data("recent-bound")) {
                $close.data("recent-bound", true);

                $close.on("click", function(e) {
                    e.preventDefault();
                    e.stopPropagation();

                    if (nozom_pos.closing_history?.active?.()) {
                        nozom_pos.closing_history.close();
                        requestAnimationFrame(update_recent_controls);
                        return;
                    }

                    if ($(".point-of-sale-app > .past-order-list").is(":visible")) {
                        const $original = $panel.find(
                            ".nozom-recent-orders-btn"
                        ).first();

                        if ($original.length) {
                            $original.trigger("click");
                        } else if (window.cur_pos?.toggle_recent_order) {
                            window.cur_pos.toggle_recent_order();
                        }
                    }

                    requestAnimationFrame(update_recent_controls);
                });
            }
        };

        update_recent_controls();

        const update_clock = () => {

			if (!$menu[0]?.isConnected) {
				clearInterval(menu_timer);
				menu_timer = null;
				return;
			}

			update_recent_controls();

            const now = new Date();

			$menu.find(".nozom-clock-time").text(
				now.toLocaleTimeString("en-US", {
					hour: "2-digit",
					minute: "2-digit",
					hour12: true
				})
			);

			$menu.find(".nozom-clock-date").text(
				now.toLocaleDateString("en-GB")
			);
		};

		update_clock();

		if (menu_timer) clearInterval(menu_timer);
		menu_timer = setInterval(update_clock, 1000);

		const pending = cint(state.queued)
			+ cint(state.failed)
			+ cint(state.conflicts);

		$menu.find(".nozom-menu-count")
			.text(pending)
			.prop("hidden", pending <= 0);
	}

	function update_queue_badges(pending) {
		$(".nozom-sync-queue-btn").each(function () {
			const $b = $(this);
			const $badge = $b.find(".nozom-sync-queue-count");
			if (!$badge.length) return;
			if (pending > 0) {
				$badge.prop("hidden", false).text(pending);
				$b.addClass("has-pending");
			} else {
				$badge.prop("hidden", true).text("0");
				$b.removeClass("has-pending");
			}
		});
	}

	function render() {
		if (!$bar || !$bar.length) return;

		const online = state.online;
		const syncing = cint(state.syncing) > 0;
		const conflicts = cint(state.conflicts);
		const failed = cint(state.failed);
		const queued = cint(state.queued);
		const pending = queued + failed + conflicts;

		$bar.toggleClass("is-offline", !online);
		$bar.toggleClass("is-online", online);
		$bar.toggleClass("is-syncing", syncing);
		$bar.toggleClass("has-pending", pending > 0);

		$bar.find(".nozom-pill-conn-text").text(online ? __("Online") : __("Offline"));
		$bar
			.find(".nozom-pill-conn")
			.toggleClass("is-online", online)
			.toggleClass("is-offline", !online);

		// Stage 74/35 — compact offline readiness: Ready = green check-circle;
		// Preparing/Not Ready = amber/red icons + hover tooltips.
		const readiness = state.offline_readiness;
		let ready_text = __("Offline Not Ready");
		let ready_cls = "is-not-ready";
		let ready_kind = "not_ready";
		if (readiness === "preparing") {
			ready_text = __("Preparing Offline");
			ready_cls = "is-preparing";
			ready_kind = "preparing";
		} else if (readiness === "ready" || readiness === "offline_mode") {
			ready_text = __("Offline Ready");
			ready_cls = "is-ready";
			ready_kind = "ready";
		} else if (
			readiness === "not_ready" ||
			readiness === "incomplete" ||
			readiness === "auth_required"
		) {
			ready_text = state.offline_readiness_message || __("Offline Not Ready");
			ready_cls = "is-not-ready";
			ready_kind = "not_ready";
		} else if (!readiness) {
			ready_text = online ? __("Preparing Offline") : __("Offline Not Ready");
			ready_cls = online ? "is-preparing" : "is-not-ready";
			ready_kind = online ? "preparing" : "not_ready";
		}
		const ready_title =
			state.offline_readiness_detail ||
			state.offline_readiness_message ||
			ready_text;
		const $ready = $bar.find(".nozom-pill-offline-ready");
		$ready
			.attr(
				"class",
				`nozom-pill nozom-pill-offline-ready is-compact ${ready_cls}`
			)
			.attr("title", ready_kind === "ready" ? ready_text : ready_title)
			.attr("aria-label", ready_text);
		$ready.find(".nozom-pill-offline-ready-icon").html(readiness_icon(ready_kind));
		$ready.find(".nozom-pill-offline-ready-text").text(ready_text);

		let sync_text = __("Synced");
		let sync_cls = "is-synced";
		if (!online) {
			if (pending) {
				sync_text = __("Pending invoices");
				sync_cls = "is-pending";
			} else {
				sync_text = __("Offline");
				sync_cls = "is-pending";
			}
		} else if (conflicts > 0) {
			sync_text = __("Synchronization error");
			sync_cls = "is-conflict";
		} else if (failed > 0) {
			sync_text = __("Synchronization error");
			sync_cls = "is-conflict";
		} else if (syncing || readiness === "preparing") {
			sync_text = __("Synchronizing");
			sync_cls = "is-syncing";
		} else if (queued > 0) {
			sync_text = __("Pending invoices");
			sync_cls = "is-pending";
		}

        const $sync = $bar.find(".nozom-pill-sync");
        $sync
            .attr("class", `nozom-pill nozom-pill-sync ${sync_cls}`)
            .attr("title", sync_text)
            .attr("aria-label", sync_text);

        if (sync_cls === "is-synced") {
            $sync.addClass("is-compact")
                .html(compact_check_icon());
        } else {
            $sync.removeClass("is-compact")
                .text(sync_text);
        }

		const $refresh = $bar.find(".nozom-refresh-items-btn");
		if ($refresh.length) {
			const refreshing = Boolean(state.catalog_refreshing || refresh_in_flight);
			const disabled = !online || refreshing;
			$refresh.prop("disabled", disabled);
			$refresh.toggleClass("is-refreshing", refreshing);
			$refresh.toggleClass("is-disabled", disabled);
			$refresh.find(".nozom-refresh-items-icon").html(
                refreshing
                    ? frappe.utils.icon("refresh", "sm")
                    : compact_check_icon()
            );
			$refresh.attr("aria-label", __("Refresh Items"));
			const ts = state.catalog_last_success_at
				? format_catalog_timestamp(state.catalog_last_success_at)
				: "";
			const hover = refreshing
				? state.catalog_progress_text || __("Refresh Items")
				: ts
					? `${__("Refresh Items")} — ${ts}`
					: __("Refresh Items");
			$refresh.attr("title", hover);
			const $meta = $refresh.find(".nozom-refresh-items-meta");
			// Keep progress visible while refreshing; last sync is hover-only otherwise.
			if (refreshing && state.catalog_progress_text) {
				$meta.prop("hidden", false).text(state.catalog_progress_text);
			} else {
				$meta.prop("hidden", true).text("");
			}
		}

		update_queue_badges(pending);
		mount_compact_menu();
		update_fullscreen_btn();
	}

	function mount(page_or_wrapper, maybe_wrapper) {
		if (page_or_wrapper?.wrapper || page_or_wrapper?.set_title) {
			ensure_bar(page_or_wrapper, maybe_wrapper ? $(maybe_wrapper) : null);
		} else {
			ensure_bar(page_ref, $(page_or_wrapper));
		}
		render();
		return $bar;
	}

	function update(partial = {}) {
		state = { ...state, ...partial };
		render();
	}

	function get_state() {
		return { ...state };
	}

	return {
		mount,
		update,
		get_state,
		toggle_fullscreen,
		is_fullscreen,
		bind_fullscreen_button,
		open_queue,
		trigger_refresh_items,
		load_catalog_timestamp,
	};
})();

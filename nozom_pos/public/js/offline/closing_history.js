frappe.provide("nozom_pos");

nozom_pos.closing_history = (() => {
    let view = null;

    const ar = () => String(
        nozom_pos.i18n?.get?.() || frappe.boot?.lang || ""
    ).toLowerCase().startsWith("ar");

    const t = (en, arabic) => ar() ? arabic : en;

    const esc = value => frappe.utils.escape_html(
        String(value ?? "")
    );

    const active = () => Boolean(
        view?.root?.[0]?.isConnected
    );

    function close() {
        if (!view) return;

        const old = view;
        view = null;

        old.root.remove();
        old.app.removeClass("nz11-history-active");

        old.inert.forEach(el => {
            if (el.isConnected) el.inert = false;
        });
    }

    function rpc(v, name, args = {}) {
        return frappe.call({
            method: "nozom_pos.api.closing_history." + name,
            args: {
                opening_entry: v.controller.pos_opening,
                ...args,
            },
            freeze: false,
        }).then(r => r.message);
    }

    function clear_preview(v, message) {
        v.selected = null;

        v.root.find(".nz11-print").prop("disabled", true);

        v.root.find(".nz11-preview").empty().append(
            $("<div>", {
                class: "nz11-placeholder"
            }).text(message)
        );
    }

    async function select(v, row, button) {
        const seq = ++v.detail_seq;

        v.root.find(".nz11-row").removeClass("is-selected");
        button.addClass("is-selected");

        clear_preview(v, t(
            "Loading report...",
            "جاري تحميل التقرير..."
        ));

        try {
            const data = await rpc(v, "get_report", {
                closing_entry: row.name,
            });

            if (view !== v || seq !== v.detail_seq) return;

            const html =
                nozom_pos.close_period.build_report_html(data);

            const frame = document.createElement("iframe");

            frame.setAttribute("sandbox", "");

            frame.setAttribute("title", t(
                "Closing Report Preview",
                "معاينة تقرير الإقفال"
            ));

            frame.srcdoc =
                "<!DOCTYPE html><html><head>" +
                "<meta charset='utf-8'>" +
                "</head><body>" +
                html +
                "</body></html>";

            v.root.find(".nz11-preview")
                .empty()
                .append(frame);

            v.selected = data;

            v.root.find(".nz11-print").prop(
                "disabled",
                !data.can_print
            );

        } catch (error) {
            if (view !== v || seq !== v.detail_seq) return;

            clear_preview(v, t(
                "Could not load report.",
                "تعذر تحميل التقرير"
            ));
        }
    }

    async function load(v, append = false) {
        const seq = ++v.list_seq;

        const $list = v.root.find(".nz11-list");
        const $more = v.root.find(".nz11-more");

        if (!append) {
            v.offset = 0;
            v.detail_seq++;

            $list.empty();

            clear_preview(v, t(
                "Select a closing report",
                "اختر تقرير الإقفال"
            ));
        }

        $more.prop("hidden", true);

        v.root.find(".nz11-state").text(
            t("Loading...", "جاري التحميل...")
        );

        try {
            const data = await rpc(v, "get_history", {
                from_date: v.root.find(".nz11-from").val(),
                to_date: v.root.find(".nz11-to").val(),
                search: v.root.find(".nz11-search").val(),
                start: v.offset,
            });

            if (view !== v || seq !== v.list_seq) return;

            const rows = data?.rows || [];

            rows.forEach(row => {
                const button = $(`
                    <button type="button" class="nz11-row">
                        <span class="nz11-row-info">
                            <strong dir="ltr">${esc(row.name)}</strong>
                            <small dir="ltr">${esc(
                                frappe.datetime.str_to_user(
                                    row.period_end_date
                                )
                            )}</small>
                        </span>

                        <span class="nz11-badge">
                            ${t("Closed", "مغلق")}
                        </span>
                    </button>
                `);

                button.on("click", () => select(v, row, button));
                $list.append(button);
            });

            v.offset += rows.length;

            $more.prop("hidden", !data.has_more);

            v.root.find(".nz11-state").text(
                !v.offset
                    ? t(
                        "No closing reports found",
                        "لا توجد تقارير إقفالات"
                    )
                    : ""
            );

        } catch (error) {
            if (view !== v || seq !== v.list_seq) return;

            v.root.find(".nz11-state").text(t(
                "Unable to load closing reports.",
                "تعذر تحميل تقارير الإقفالات"
            ));
        }
    }

    function open(controller) {
        if (active()) {
            close();
            return;
        }

        close();

        if (!controller?.pos_opening) {
            frappe.msgprint(t(
                "No active POS period.",
                "لا توجد فترة صندوق مفتوحة."
            ));
            return;
        }

        if (
            nozom_pos.offline?.network &&
            !nozom_pos.offline.network.is_online()
        ) {
            frappe.msgprint(t(
                "Closing history requires an online connection.",
                "تقارير الإقفالات السابقة تحتاج إلى اتصال بالإنترنت."
            ));
            return;
        }

        const app = controller.wrapper
            .find(".point-of-sale-app")
            .first();

        if (!app.length) return;

        const root = $(`
            <section class="nz11-history" dir="ltr">

                <div class="nz11-history-list"
                     dir="${ar() ? "rtl" : "ltr"}">

                    <div class="nz11-toolbar">
                        <strong>${t(
                            "Previous Closing Reports",
                            "تقارير الإقفالات السابقة"
                        )}</strong>

                        <button type="button"
                                class="nz11-filter-toggle"
                                aria-expanded="false">
                            ${t("Show Filters", "إظهار الفلاتر")}
                        </button>
                    </div>

                    <div class="nz11-filters" hidden>

                        <input class="form-control nz11-search"
                               placeholder="${t(
                                   "Search closing entry",
                                   "بحث برقم الإقفال"
                               )}">

                        <div class="nz11-date-fields">
                            <label>
                                ${t("From", "من")}
                                <input type="date"
                                       class="form-control nz11-from">
                            </label>

                            <label>
                                ${t("To", "إلى")}
                                <input type="date"
                                       class="form-control nz11-to">
                            </label>
                        </div>

                        <div class="nz11-filter-actions">
                            <button type="button"
                                    class="btn btn-primary nz11-apply">
                                ${t("Search", "بحث")}
                            </button>

                            <button type="button"
                                    class="btn btn-default nz11-reset">
                                ${t("All Dates", "كل التواريخ")}
                            </button>
                        </div>
                    </div>

                    <div class="nz11-state"></div>
                    <div class="nz11-list"></div>

                    <button type="button"
                            class="btn btn-default nz11-more"
                            hidden>
                        ${t("Load More", "عرض المزيد")}
                    </button>

                </div>

                <div class="nz11-summary">

                    <div class="nz11-preview"></div>

                    <aside class="nz11-actions"
                           dir="${ar() ? "rtl" : "ltr"}">

                        <strong>${t(
                            "Actions",
                            "الإجراءات"
                        )}</strong>

                        <button type="button"
                                class="nz11-print"
                                disabled>

                            <svg viewBox="0 0 24 24"
                                 width="25"
                                 height="25"
                                 fill="none"
                                 stroke="currentColor"
                                 stroke-width="1.8"
                                 stroke-linecap="round"
                                 stroke-linejoin="round"
                                 aria-hidden="true">

                                <path d="M6 9V3h12v6M6 18H3V9h18v9h-3"/>
                                <rect x="6" y="14" width="12" height="7"/>
                                <path d="M17 12h1"/>

                            </svg>

                            <span>${t("Print", "طباعة")}</span>

                        </button>

                    </aside>

                </div>

            </section>
        `);

        const inert = app.children().toArray()
            .filter(el => !el.inert);

        inert.forEach(el => {
            el.inert = true;
        });

        const v = {
            root,
            app,
            controller,
            inert,
            list_seq: 0,
            detail_seq: 0,
            offset: 0,
            selected: null,
        };

        view = v;

        app.addClass("nz11-history-active").append(root);

        root.find(".nz11-filter-toggle").on("click", function () {
            const filters = root.find(".nz11-filters");

            const show = filters.prop("hidden");

            filters.prop("hidden", !show);

            $(this)
                .attr("aria-expanded", String(show))
                .text(
                    show
                        ? t("Hide Filters", "إخفاء الفلاتر")
                        : t("Show Filters", "إظهار الفلاتر")
                );
        });

        root.find(".nz11-apply").on("click", () => load(v));

        root.find(".nz11-reset").on("click", () => {
            root.find(
                ".nz11-search,.nz11-from,.nz11-to"
            ).val("");

            load(v);
        });

        root.find(".nz11-search").on("keydown", e => {
            if (e.key === "Enter") load(v);
        });

        root.find(".nz11-more").on(
            "click",
            () => load(v, true)
        );

        root.find(".nz11-print").on("click", () => {
            if (view === v && v.selected?.can_print) {
                nozom_pos.close_period.print_closing(v.selected);
            }
        });

        load(v);
    }

    return { open, close, active };
})();

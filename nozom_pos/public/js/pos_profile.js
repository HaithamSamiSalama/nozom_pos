frappe.ui.form.on("POS Profile", {
	refresh(frm) {
		render_nozom_print_logo_preview(frm);
		render_nozom_print_connect_button(frm);
	},

	nozom_printing_method(frm) {
		render_nozom_print_connect_button(frm);
	},

	nozom_print_logo(frm) {
		render_nozom_print_logo_preview(frm);
	},

	nozom_print_logo_size(frm) {
		render_nozom_print_logo_preview(frm);
	},
});

function render_nozom_print_connect_button(frm) {
    const arabic = String(
        frappe.boot?.lang ||
        document.documentElement.lang ||
        ""
    ).toLowerCase().startsWith("ar")
        || document.documentElement.dir === "rtl";

    const tr = (en, ar) => arabic ? ar : en;

    frm.remove_custom_button(__("Connect NOZOM Print Device"));

    const field = frm.fields_dict.nozom_printing_method;
    const $wrapper = field?.$wrapper;

    if (!$wrapper) return;

    $wrapper.find(".nozom-print-connect-inline").remove();

    if (frm.doc.nozom_printing_method !== "NOZOM Print") return;

    const $container = $("<div>")
        .addClass("nozom-print-connect-inline")
        .css({
            marginTop: "10px",
            marginBottom: "8px"
        });

    const $button = $("<button>")
        .attr("type", "button")
        .addClass("btn btn-primary")
        .css({
            minHeight: "44px",
            padding: "10px 18px",
            width: "100%",
            maxWidth: "420px",
            whiteSpace: "normal"
        })
        .text(tr(
            "Test NOZOM Print Connection",
            "اختبار الاتصال مع طباعة نُظُم"
        ));

    $button.on("click", async function () {
        if (frm.is_new()) {
            frappe.msgprint(tr(
                "Save the POS Profile before testing the connection.",
                "يرجى حفظ إعدادات نقطة البيع قبل اختبار الاتصال."
            ));
            return;
        }

        $button.prop("disabled", true);

        try {
            if (frm.is_dirty()) {
                const response = await frappe.call({
                    method:
                        "nozom_pos.api.nozom_print.get_printing_method",
                    args: {
                        pos_profile: frm.doc.name
                    }
                });

                if (
                    response.message?.printing_method !== "NOZOM Print"
                ) {
                    frappe.msgprint(tr(
                        "Save the printing method before testing the connection.",
                        "يرجى حفظ طريقة الطباعة قبل اختبار الاتصال."
                    ));
                    return;
                }
            }

            if (!window.nozom_pos?.printing?.test_connection) {
                await frappe.require(
                    "/assets/nozom_pos/js/printing/print_router.js"
                );
            }

            if (!window.nozom_pos?.printing?.test_connection) {
                throw new Error("Connection test module unavailable");
            }

            await nozom_pos.printing.test_connection({
                pos_profile: frm.doc.name,
                kitchen: Boolean(frm.doc.print_format_2)
            });

        } catch (_) {
            frappe.msgprint({
                title: __("NOZOM Print"),
                indicator: "red",
                message: tr(
                    "Connection test could not start.",
                    "تعذر بدء اختبار الاتصال."
                )
            });

        } finally {
            $button.prop("disabled", false);
        }
    });

    $container.append($button);
    $wrapper.append($container);
}

function render_nozom_print_logo_preview(frm) {
	const field = frm.fields_dict.nozom_print_logo_preview;
	if (!field?.$wrapper) return;

	const logo = cstr(frm.doc.nozom_print_logo || "").trim();

	if (!logo) {
		field.$wrapper.html(`
			<div style="
				border:1px dashed var(--border-color);
				border-radius:8px;
				padding:14px;
				text-align:center;
				color:var(--text-muted);
				background:var(--control-bg);
			">
				${__("No print logo selected")}
			</div>
		`);
		return;
	}

	const safe_logo = frappe.utils.escape_html(logo);
	let raw_size = parseInt(frm.doc.nozom_print_logo_size, 10);
	if (isNaN(raw_size) || raw_size <= 0) {
		raw_size = 55;
	} else if (raw_size < 20) {
		raw_size = 20;
	} else if (raw_size > 120) {
		raw_size = 120;
	}

	field.$wrapper.html(`
		<div style="
			border:1px solid var(--border-color);
			border-radius:8px;
			padding:10px;
			background:#fff;
			text-align:center;
			max-width:340px;
		">
			<div style="
				font-size:12px;
				font-weight:600;
				margin-bottom:8px;
				color:var(--text-muted);
			">
				${__("Receipt Logo Preview")} (${raw_size}px)
			</div>

			<img
				src="${safe_logo}"
				alt="${__("Print Logo")}"
				style="
					display:block;
					margin:0 auto;
					max-width:100%;
					max-height:${raw_size}px;
					width:auto;
					height:auto;
					object-fit:contain;
				"
			>
		</div>
	`);
}


/* NOZOM POS keyboard profile validation */
frappe.ui.form.on("POS Profile", {
    validate(frm) {
        if (Number(frm.doc.nozom_pos_keyboard_enabled) !== 1) {
            return;
        }

        const seen = new Set();

        for (let i = 1; i <= 12; i++) {
            const field = `nozom_pos_keyboard_f${i}`;
            const value = frm.doc[field];

            if (!value || value === "None") continue;

            if (seen.has(value)) {
                frappe.throw(
                    __("Keyboard shortcut functions must be unique.")
                );
            }

            seen.add(value);
        }
    }
});

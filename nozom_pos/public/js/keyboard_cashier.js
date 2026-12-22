/* NOZOM POS keyboard cashier adapter */
(function (root) {
    "use strict";

    const ns = root.nozom_pos = root.nozom_pos || {};
    let activeEngine = null;
    let extraKeyboardHandler = null;

    function detachExtraKeyboard() {
        if (extraKeyboardHandler) {
            document.removeEventListener(
                "keydown", extraKeyboardHandler, true
            );
            extraKeyboardHandler = null;
        }
    }
    let lastReceipt = null;

    function receiptScope(pos) {
        const opening = pos?.pos_opening;
        const shift = typeof opening === "string"
            ? opening : opening?.name;

        const profile = pos?.pos_profile;
        const user = root.frappe?.session?.user;

        if (!shift || !profile || !user) return null;

        return JSON.stringify([user, profile, shift]);
    }

    function validReceipt(doc, reference) {
        return Boolean(
            doc && reference &&
            ["POS Invoice", "Sales Invoice"].includes(doc.doctype) &&
            doc.doctype === reference.doctype &&
            doc.name === reference.name &&
            Number(doc.docstatus) === 1 &&
            ![true, 1, "1"].includes(doc.is_return) &&
            doc.pos_profile === reference.profile &&
            doc.owner === reference.user
        );
    }

    function rememberLastReceipt(pos, result, doc) {
        const scope = receiptScope(pos);

        if (!scope || !result || result.offline ||
            result.tx || result.local_receipt_no) return false;

        const reference = {
            scope,
            pos,
            doctype: result.doctype,
            name: result.name,
            profile: pos.pos_profile,
            user: root.frappe.session.user,
            print_format: result.print_format
        };

        if (!validReceipt(doc, reference)) return false;

        lastReceipt = Object.freeze(reference);
        return true;
    }

    function canReprintLast(pos) {
        return Boolean(
            lastReceipt &&
            lastReceipt.pos === pos &&
            lastReceipt.scope === receiptScope(pos) &&
            typeof ns.printing?.print_document === "function" &&
            typeof root.frappe?.db?.get_doc === "function" &&
            typeof root.frappe?.model?.can_print === "function" &&
            root.frappe.model.can_print(lastReceipt.doctype)
        );
    }

    async function reprintLastReceipt(pos, guard) {
        if (!guard() || !canReprintLast(pos)) return false;

        const reference = lastReceipt;

        const doc = await root.frappe.db.get_doc(
            reference.doctype,
            reference.name
        );

        if (!guard() ||
            !canReprintLast(pos) ||
            lastReceipt !== reference ||
            !validReceipt(doc, reference)) {
            return false;
        }

        const result = await ns.printing.print_document({
            doctype: doc.doctype,
            name: doc.name,
            print_format: reference.print_format ||
                pos.frm?.pos_print_format ||
                pos.settings?.print_format,
            letter_head: doc.letter_head,
            language: doc.language || root.frappe.boot?.lang,
            pos_profile: reference.profile,
            settings: pos.settings,
            doc,
            kitchen: false,
            job_type: "RECEIPT"
        });

        if (!result?.ok && !result?.notified &&
            !result?.dialog_opened) {
            root.frappe.msgprint(
                __("Could not start printing.")
            );
        }

        return result;
    }

    function profileConfig(settings = {}) {
        const api = ns.keyboard_shortcuts;
        const mapping = {};

        for (const key of api.KEYS) {
            const field =
                "nozom_pos_keyboard_" + key.toLowerCase();

            const value = settings[field];

            mapping[key] = value == null || value === ""
                ? api.DEFAULTS[key]
                : Object.keys(api.ACTIONS).find(
                    action => api.ACTIONS[action] === value
                ) || "invalid";
        }

        return {
            enabled: settings.nozom_pos_keyboard_enabled,
            show_bar: settings.nozom_pos_keyboard_show_bar,
            mapping
        };
    }

    function visible(component) {
        return Boolean(component?.is?.(":visible"));
    }

    const ITEM_ACTIONS = Object.freeze({
        edit_quantity: "qty",
        edit_price: "rate",
        apply_discount: "discount_percentage"
    });

    function itemActionButton(pos, action) {
        const field = ITEM_ACTIONS[action];

        if (!field || !pos.cart?.item_is_selected) {
            return null;
        }

        if (action === "edit_price" &&
            ![true, 1, "1"].includes(
                pos.cart.allow_rate_change
            )) return null;

        if (action === "apply_discount" &&
            ![true, 1, "1"].includes(
                pos.cart.allow_discount_change
            )) return null;

        const details = pos.item_details;

        if (!visible(details?.$component) ||
            !details.current_item?.name ||
            !details.current_item?.doctype) {
            return null;
        }

        const $button = pos.cart.$numpad_section
            ?.find(
                `.numpad-btn[data-button-value="${field}"]`
            )
            ?.filter(":visible");

        if (!$button || $button.length !== 1 ||
            $button.prop("disabled") ||
            $button.hasClass("disabled") ||
            $button.attr("aria-disabled") === "true" ||
            $button.css("pointer-events") === "none") {
            return null;
        }

        return $button;
    }

    function canHoldInvoice(pos) {
        const button = pos.cart?.$save_draft_btn;
        const doc = pos.frm?.doc;

        return Boolean(
            doc &&
            Number(doc.docstatus) === 0 &&
            typeof pos.save_draft_event === "function" &&
            typeof pos.is_cart_empty === "function" &&
            !pos.is_cart_empty() &&
            (doc.items || []).length &&
            visible(button) &&
            button.length === 1 &&
            !button.prop("disabled") &&
            !button.hasClass("disabled") &&
            button.attr("aria-disabled") !== "true" &&
            button.css("pointer-events") !== "none"
        );
    }

    function canRecallInvoice(pos) {
        const doc = pos.frm?.doc;

        return Boolean(
            doc &&
            Number(doc.docstatus) === 0 &&
            typeof pos.is_cart_empty === "function" &&
            pos.is_cart_empty() &&
            !(doc.items || []).length &&
            !doc._nozom_local_draft_id &&
            !doc.is_return &&
            !doc.order_notes &&
            !doc.nozom_order_number &&
            pos.frm.is_new?.() === true &&
            typeof pos.toggle_recent_order_list === "function" &&
            pos.recent_order_list &&
            pos.order_summary
        );
    }

    const PAYMENT_ACTIONS = Object.freeze({
        cash_payment: "cash",
        card_payment: "card",
        payment_screen: "default"
    });

    let paymentIntent = null;

    function checkoutButton(pos) {
        const doc = pos.frm?.doc;

        if (!doc ||
            Number(doc.docstatus) !== 0 ||
            !(doc.items || []).length ||
            pos._nozom_checkout_inflight ||
            pos._nozom_keyboard_checkout_opening ||
            visible(pos.item_details?.$component)) {
            return null;
        }

        const button = pos.cart?.$totals_section
            ?.find(".checkout-btn")
            ?.filter(":visible");

        if (!button || button.length !== 1 ||
            !button.hasClass("highlighted") ||
            button.hasClass("disabled") ||
            button.prop("disabled") ||
            button.attr("aria-disabled") === "true" ||
            button.css("pointer-events") === "none") {
            return null;
        }

        return button;
    }

    function preferredPaymentMode(rows, preference) {
        const types = preference === "cash"
            ? ["cash"]
            : preference === "card"
                ? ["card", "credit card", "debit card"]
                : [];

        const matches = (Array.isArray(rows) ? rows : [])
            .filter(row =>
                row?.mode_of_payment &&
                types.includes(
                    String(row.type || "").trim().toLowerCase()
                )
            );

        return matches.length === 1 &&
            String(matches[0].account || "").trim()
            ? matches[0].mode_of_payment
            : null;
    }

    function takePaymentIntent(pos) {
        const intent = paymentIntent;
        paymentIntent = null;

        if (!intent ||
            intent.pos !== pos ||
            intent.doc !== pos.frm?.doc ||
            Date.now() > intent.expires) {
            return null;
        }

        return intent.preference;
    }

    // NOZOM_KEYBOARD_CART_NAVIGATION
    function nextCartIndex(count, current, direction) {
        if (!Number.isInteger(count) || count < 1) {
            return -1;
        }

        if (direction !== -1 && direction !== 1) {
            return -1;
        }

        if (current < 0 || current >= count) {
            return direction === 1 ? 0 : count - 1;
        }

        return Math.max(
            0,
            Math.min(count - 1, current + direction)
        );
    }

    function cartNavigationTarget(pos, direction) {
        const cart = pos.cart;
        const doc = pos.frm?.doc;

        if (!doc || Number(doc.docstatus) !== 0 ||
            !Array.isArray(doc.items) ||
            typeof cart?.toggle_item_highlight !== "function") {
            return null;
        }

        const rows = cart.$cart_items_wrapper
            ?.find(".cart-item-wrapper")
            ?.filter(":visible");

        if (!rows?.length) return null;

        const selected = rows.filter(".active-item");

        if (selected.length > 1) return null;

        const current = selected.length
            ? rows.index(selected[0])
            : -1;

        const index = nextCartIndex(
            rows.length, current, direction
        );

        if (index < 0) return null;

        const row = rows.eq(index);
        const name = row.attr("data-row-name");

        if (!name ||
            !doc.items.some(item =>
                escape(item.name) === name
            )) {
            return null;
        }

        return {
            row,
            unchanged: current === index
        };
    }

    // NOZOM_KEYBOARD_SELECTED_ITEM_EDITOR
    function selectedCartItem(pos) {
        const doc = pos.frm?.doc;

        if (!doc ||
            Number(doc.docstatus) !== 0 ||
            !Array.isArray(doc.items)) return null;

        const rows = pos.cart?.$cart_items_wrapper
            ?.find(".cart-item-wrapper.active-item")
            ?.filter(":visible");

        if (!rows || rows.length !== 1) return null;

        const name = rows.attr("data-row-name");

        if (!name) return null;

        const matches = doc.items.filter(item =>
            item.name && escape(item.name) === name
        );

        return matches.length === 1 ? matches[0] : null;
    }

    function canOpenItemAction(pos, action) {
        const field = ITEM_ACTIONS[action];
        const details = pos.item_details;
        const cart = pos.cart;

        if (!field || !details || !cart ||
            pos._nozom_keyboard_item_opening ||
            pos._nozom_checkout_inflight ||
            pos._nozom_keyboard_checkout_opening ||
            details._nozom_rendering_form) return false;

        if (action === "edit_price" &&
            (![true, 1, "1"].includes(cart.allow_rate_change) ||
             ![true, 1, "1"].includes(details.allow_rate_change))) {
            return false;
        }

        if (action === "apply_discount" &&
            (![true, 1, "1"].includes(cart.allow_discount_change) ||
             ![true, 1, "1"].includes(details.allow_discount_change))) {
            return false;
        }

        const item = selectedCartItem(pos);

        if (!item?.name || !item?.doctype) return false;

        if (visible(details.$component)) {
            return details.current_item?.name === item.name &&
                details.current_item?.doctype === item.doctype;
        }

        return typeof details.toggle_item_details_section === "function" &&
            !details.current_item?.name;
    }

    function editorControl(details, action) {
        switch (action) {
            case "edit_quantity":
                return details.qty_control;
            case "edit_price":
                return details.rate_control;
            case "apply_discount":
                return details.item_discount_value_control;
            default:
                return null;
        }
    }

    // NOZOM_KEYBOARD_CART_MUTATIONS
    function nextKeyboardQuantity(item, direction) {
        if (!item || ![-1, 1].includes(direction)) {
            return null;
        }

        const qty = Number(item.qty);

        if (!Number.isSafeInteger(qty) || qty < 1 ||
            item.has_serial_no ||
            item.has_batch_no ||
            item.serial_no ||
            item.batch_no ||
            item.serial_and_batch_bundle ||
            item.is_weighted ||
            item.scale_barcode ||
            item.nozom_scale_barcode ||
            !item.uom ||
            item.uom !== item.stock_uom ||
            !["nos", "unit", "units", "pcs", "piece", "pieces", "each"]
                .includes(String(item.uom).trim().toLowerCase()) ||
            Number(item.conversion_factor) !== 1) {
            return null;
        }

        const next = qty + direction;

        return Number.isSafeInteger(next) && next > 0
            ? next : null;
    }

    // NOZOM_KEYBOARD_OFFLINE_STAGE08D
    function connectionAllowsAction(online, action) {
        if (online === true) return true;

        if (online !== false) return false;

        return [
            "item_search",
            "cart_navigation"
        ].includes(action);
    }

    function mount(pos) {
        detachExtraKeyboard();
        ns.keyboard_bar?.unmount?.();
        ns.keyboard_labels?.unmount?.();
        activeEngine?.detach();
        activeEngine = null;
        paymentIntent = null;

        const api = ns.keyboard_shortcuts;
        if (!api || !pos) return;

        const config = profileConfig(pos.settings || {});

        function canRun(action) {
            if (frappe.get_route_str?.() !== "point-of-sale") {
                return false;
            }

            if (document.visibilityState === "hidden") {
                return false;
            }

            if (typeof cur_pos === "undefined" ||
                cur_pos !== pos) return false;

            if (!visible(pos.wrapper) ||
                !visible(pos.$components_wrapper)) return false;

            if (pos.nozom_period_closed ||
                pos.nozom_close_in_progress ||
                !pos.pos_opening) return false;

            if (pos._main_components_active === false ||
                pos._nozom_keyboard_item_opening ||
                pos._nozom_keyboard_cart_mutating) return false;

            if (!visible(pos.cart?.$component)) return false;

            const itemAction =
                Object.prototype.hasOwnProperty.call(
                    ITEM_ACTIONS, action
                );

            if (visible(pos.payment?.$component) ||
                (!itemAction &&
                    visible(pos.item_details?.$component)) ||
                visible(pos.recent_order_list?.$component) ||
                visible(pos.order_summary?.$component)) return false;

            if ($(".modal:visible, #freeze:visible").length) {
                return false;
            }

            if (pos.wrapper.hasClass(
                "nozom-pos-period-locked-host"
            )) return false;

            const doc = pos.frm?.doc;

            if (!doc || Number(doc.docstatus) !== 0) {
                return false;
            }

            // Allow only verified non-mutating offline actions.
            if (!connectionAllowsAction(
                pos.is_pos_online?.(),
                action
            )) return false;

            if (action === "cart_quantity" ||
                action === "cart_remove") {

                const item = selectedCartItem(pos);

                if (!item?.name || !item?.doctype ||
                    pos._nozom_checkout_inflight ||
                    pos._nozom_keyboard_checkout_opening ||
                    [true, 1, "1"].includes(doc.is_return)) {
                    return false;
                }

                if (action === "cart_quantity") {
                    return typeof pos.on_cart_update === "function";
                }

                return typeof pos.remove_item_from_cart === "function" &&
                    typeof pos.item_details?.toggle_item_details_section === "function" &&
                    !pos.item_details.current_item?.name &&
                    !item.has_serial_no &&
                    !item.has_batch_no &&
                    !item.serial_no &&
                    !item.batch_no &&
                    !item.serial_and_batch_bundle;
            }

            if (action === "cart_navigation") {
                return !pos._nozom_checkout_inflight &&
                    !pos._nozom_keyboard_checkout_opening &&
                    ![true, 1, "1"].includes(doc.is_return);
            }

            if (itemAction) {
                return canOpenItemAction(pos, action);
            }

            if (Object.prototype.hasOwnProperty.call(
                PAYMENT_ACTIONS, action
            )) {
                if (paymentIntent) return false;

                if (action !== "payment_screen" &&
                    [true, 1, "1"].includes(doc.is_return)) {
                    return false;
                }

                return Boolean(checkoutButton(pos));
            }

            if (action === "reprint_last_invoice") {
                return canReprintLast(pos);
            }

            if (action === "hold_invoice") {
                return canHoldInvoice(pos);
            }

            if (action === "recall_invoice") {
                return canRecallInvoice(pos);
            }

            if (action === "new_invoice") {
                return typeof pos.is_cart_empty === "function" &&
                    typeof pos.load_new_invoice_on_pos === "function" &&
                    pos.is_cart_empty() &&
                    !(doc.items || []).length &&
                    !doc._nozom_local_draft_id &&
                    !doc.is_return &&
                    pos.frm.is_new?.() === true &&
                    !doc.order_notes &&
                    !doc.nozom_order_number;
            }

            if (action === "item_search") {
                return visible(pos.item_selector?.$component) &&
                    visible(pos.item_selector?.search_field?.$input) &&
                    !pos.item_selector.search_field.$input.prop("disabled") &&
                    typeof pos.item_selector.search_field.set_focus
                        === "function";
            }

            if (action === "select_customer") {
                const field = pos.cart?.customer_field;

                return visible(field?.$input) &&
                    !field.$input.prop("disabled") &&
                    !field.$input.prop("readonly") &&
                    typeof field.set_focus === "function";
            }

            return false;
        }

        async function runItemAction(action) {
            if (!canRun(action)) return false;

            const item = selectedCartItem(pos);
            const details = pos.item_details;
            const doc = pos.frm.doc;

            if (!item) return false;

            pos._nozom_keyboard_item_opening = true;

            try {
                if (!visible(details.$component)) {
                    await details.toggle_item_details_section(item);
                }

                if (pos.frm?.doc !== doc ||
                    typeof cur_pos === "undefined" ||
                    cur_pos !== pos ||
                    frappe.get_route_str?.() !== "point-of-sale" ||
                    pos.nozom_period_closed ||
                    pos.nozom_close_in_progress ||
                    !visible(details.$component) ||
                    details.current_item?.name !== item.name ||
                    details.current_item?.doctype !== item.doctype ||
                    !doc.items.some(row => row.name === item.name)) {
                    return false;
                }

                if (action === "edit_price" &&
                    ![true, 1, "1"].includes(details.allow_rate_change)) {
                    return false;
                }

                if (action === "apply_discount" &&
                    ![true, 1, "1"].includes(details.allow_discount_change)) {
                    return false;
                }

                const control = editorControl(details, action);

                if (!control ||
                    typeof control.set_focus !== "function" ||
                    [true, 1, "1"].includes(control.df?.read_only) ||
                    !visible(control.$input) ||
                    control.$input.prop("disabled") ||
                    control.$input.prop("readonly")) {
                    return false;
                }

                const field = ITEM_ACTIONS[action];

                pos.cart.numpad_value = "";

                pos.cart.toggle_numpad_field_edit?.(field);

                control.set_focus();

                return true;

            } finally {
                pos._nozom_keyboard_item_opening = false;
            }
        }

        async function runCartQuantity(direction) {
            if (!canRun("cart_quantity")) return false;

            const item = selectedCartItem(pos);
            const qty = nextKeyboardQuantity(item, direction);

            if (qty === null) return false;

            pos._nozom_keyboard_cart_mutating = true;

            try {
                await pos.on_cart_update({
                    field: "qty",
                    value: qty,
                    item
                });

                return true;

            } finally {
                pos._nozom_keyboard_cart_mutating = false;
            }
        }

        function requestCartRemoval() {
            if (!canRun("cart_remove")) return;

            const item = selectedCartItem(pos);
            const doc = pos.frm.doc;

            if (!item) return;

            frappe.confirm(
                __("Remove the selected item?"),
                async () => {
                    if (!canRun("cart_remove") ||
                        pos.frm?.doc !== doc ||
                        selectedCartItem(pos)?.name !== item.name ||
                        frappe.get_route_str?.() !== "point-of-sale") {
                        return;
                    }

                    pos._nozom_keyboard_cart_mutating = true;

                    try {
                        const details = pos.item_details;

                        await details.toggle_item_details_section(item);

                        if (pos.frm?.doc !== doc ||
                            cur_pos !== pos ||
                            frappe.get_route_str?.() !== "point-of-sale" ||
                            pos.nozom_period_closed ||
                            pos.nozom_close_in_progress ||
                            pos._nozom_checkout_inflight ||
                            pos._nozom_keyboard_checkout_opening ||
                            details.current_item?.name !== item.name ||
                            details.current_item?.doctype !== item.doctype ||
                            !visible(details.$component) ||
                            !doc.items.some(row => row.name === item.name)) {
                            return;
                        }

                        await pos.remove_item_from_cart();

                    } catch (error) {
                        console.error("NOZOM keyboard removal:", error);
                    } finally {
                        pos._nozom_keyboard_cart_mutating = false;
                    }
                }
            );
        }

        function runPaymentAction(action) {
            if (!canRun(action)) return;

            const button = checkoutButton(pos);
            if (!button) return;

            const intent = {
                pos,
                doc: pos.frm.doc,
                preference: PAYMENT_ACTIONS[action],
                expires: Date.now() + 1000
            };

            paymentIntent = intent;

            try {
                button.trigger("click");
            } finally {
                if (paymentIntent === intent) {
                    paymentIntent = null;
                }
            }
        }

        const actions = {
            reprint_last_invoice: () =>
                reprintLastReceipt(
                    pos,
                    () => canRun("reprint_last_invoice")
                ),
            cash_payment: () =>
                runPaymentAction("cash_payment"),
            card_payment: () =>
                runPaymentAction("card_payment"),
            payment_screen: () =>
                runPaymentAction("payment_screen"),
            hold_invoice: () => {
                if (canRun("hold_invoice")) {
                    return pos.save_draft_event();
                }
            },
            recall_invoice: () => {
                if (canRun("recall_invoice")) {
                    return pos.toggle_recent_order_list(true);
                }
            },
            edit_quantity: () =>
                runItemAction("edit_quantity"),
            edit_price: () =>
                runItemAction("edit_price"),
            apply_discount: () =>
                runItemAction("apply_discount"),
            new_invoice: () => {
                if (canRun("new_invoice")) {
                    return pos.load_new_invoice_on_pos();
                }
            },
            item_search: () => {
                if (canRun("item_search")) {
                    pos.item_selector.search_field.set_focus();
                }
            },
            select_customer: () => {
                if (canRun("select_customer")) {
                    pos.cart.customer_field.set_focus();
                }
            }
        };

        activeEngine = api.create({
            config,
            actions,
            canRun,
            onError(error, action) {
                console.error(
                    "NOZOM keyboard action failed",
                    action,
                    error
                );
            }
        });

        activeEngine.attach(document);

        // NOZOM_KEYBOARD_EXTRA_ALIASES
        const normalized = api.normalize(config);

        if (normalized.enabled) {
            extraKeyboardHandler = function(event) {
                const mutationKey = ["+", "-", "Delete"]
                    .includes(event.key);

                if (mutationKey &&
                    !event.defaultPrevented &&
                    !event.isComposing &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    !event.altKey &&
                    (!event.shiftKey || event.key === "+")) {

                    const target = event.target;

                    if (frappe.get_route_str?.() !== "point-of-sale" ||
                        target?.isContentEditable ||
                        target?.closest?.(
                            "input, textarea, select, button, a, [contenteditable], [role=combobox], [role=listbox]"
                        )) {
                        return;
                    }

                    const action = event.key === "Delete"
                        ? "cart_remove" : "cart_quantity";

                    if (!canRun(action)) return;

                    event.preventDefault();
                    event.stopImmediatePropagation();

                    if (event.repeat) return;

                    if (action === "cart_remove") {
                        requestCartRemoval();
                    } else {
                        runCartQuantity(
                            event.key === "+" ? 1 : -1
                        ).catch(error =>
                            console.error("NOZOM keyboard quantity:", error)
                        );
                    }

                    return;
                }

                if (!event.defaultPrevented &&
                    !event.isComposing &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    !event.altKey &&
                    !event.shiftKey &&
                    ["ArrowUp", "ArrowDown"].includes(event.key)) {

                    const target = event.target;

                    if (frappe.get_route_str?.() !== "point-of-sale" ||
                        target?.isContentEditable ||
                        target?.closest?.(
                            "input, textarea, select, button, a, [contenteditable], [role=combobox], [role=listbox]"
                        ) ||
                        !canRun("cart_navigation")) {
                        return;
                    }

                    const direction =
                        event.key === "ArrowUp" ? -1 : 1;

                    const selection =
                        cartNavigationTarget(pos, direction);

                    if (!selection) return;

                    event.preventDefault();
                    event.stopImmediatePropagation();

                    if (event.repeat || selection.unchanged) {
                        return;
                    }

                    pos.cart.toggle_item_highlight(
                        selection.row[0]
                    );

                    selection.row[0].scrollIntoView?.({
                        block: "nearest",
                        inline: "nearest"
                    });

                    return;
                }

                if (event.defaultPrevented ||
                    event.isComposing ||
                    event.altKey ||
                    event.shiftKey ||
                    !(event.ctrlKey || event.metaKey) ||
                    (event.ctrlKey && event.metaKey)) {
                    return;
                }

                if (frappe.get_route_str?.() !== "point-of-sale") {
                    return;
                }

                const target = event.target;
                if (target?.isContentEditable ||
                    target?.closest?.(
                        "input, textarea, select, [contenteditable=true]"
                    )) {
                    return;
                }

                const key = String(event.key || "").toLowerCase();

                const action = key === "f"
                    ? "item_search"
                    : key === "p"
                        ? "reprint_last_invoice"
                        : null;

                if (!action || !canRun(action)) return;

                const mappedKey = api.keyFor(action, config);
                if (!mappedKey) return;

                event.preventDefault();
                event.stopImmediatePropagation();

                if (event.repeat) return;

                document.dispatchEvent(
                    new KeyboardEvent("keydown", {
                        key: mappedKey,
                        bubbles: true,
                        cancelable: true
                    })
                );
            };

            document.addEventListener(
                "keydown", extraKeyboardHandler, true
            );
        }
        ns.keyboard_labels?.mount?.(pos, config);

        ns.keyboard_bar?.mount?.(pos, config, {
            canRun(action) {
                return typeof actions[action] === "function" &&
                    canRun(action);
            },
            execute(key) {
                const event = new KeyboardEvent("keydown", {
                    key,
                    bubbles: true,
                    cancelable: true
                });

                document.dispatchEvent(event);
            }
        });
    }

    function unmount() {
        detachExtraKeyboard();
        ns.keyboard_bar?.unmount?.();
        ns.keyboard_labels?.unmount?.();
        lastReceipt = null;
        activeEngine?.detach();
        activeEngine = null;
        paymentIntent = null;
    }

    ns.keyboard_cashier = Object.freeze({
        mount,
        unmount,
        profileConfig,
        nextCartIndex,
        cartNavigationTarget,
        selectedCartItem,
        nextKeyboardQuantity,
        connectionAllowsAction,
        canOpenItemAction,
        editorControl,
        itemActionButton,
        canHoldInvoice,
        canRecallInvoice,
        checkoutButton,
        preferredPaymentMode,
        takePaymentIntent,
        receiptScope,
        validReceipt,
        rememberLastReceipt,
        canReprintLast,
        reprintLastReceipt
    });
})(globalThis);

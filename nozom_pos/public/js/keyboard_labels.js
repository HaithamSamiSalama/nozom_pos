/* NOZOM POS dynamic keyboard labels */
(function (root) {
    "use strict";

    const ns = root.nozom_pos = root.nozom_pos || {};
    const ATTR = "data-nozom-function-key";
    let observer = null;
    let current = null;
    let frame = null;
    const decorated = new Set();

    function labelPlan(config) {
        const api = ns.keyboard_shortcuts;
        if (!api) return {};

        const result = {};

        for (const action of Object.keys(api.ACTIONS)) {
            if (action === "none") continue;
            const key = api.keyFor(action, config);
            if (key) result[action] = key;
        }

        return result;
    }

    function clear() {
        for (const node of decorated) {
            node.removeAttribute(ATTR);
        }
        decorated.clear();
    }

    function refresh() {
        if (!current) return;

        const {pos, config, host} = current;
        const plan = labelPlan(config);
        const desired = new Map();

        function mark(node, action) {
            if (!node || !host.contains(node)) return;
            if (plan[action]) desired.set(node, plan[action]);
        }

        function markAll(selector, action) {
            host.querySelectorAll(selector).forEach(
                node => mark(node, action)
            );
        }

        markAll(
            ".nozom-save-draft-btn",
            "hold_invoice"
        );

        markAll(
            ".nozom-recent-orders-btn",
            "recall_invoice"
        );

        markAll(
            ".checkout-btn",
            "payment_screen"
        );

        markAll(
            '.numpad-btn[data-button-value="qty"]',
            "edit_quantity"
        );

        if ([true, 1, "1"].includes(
            pos.cart?.allow_rate_change
        )) {
            markAll(
                '.numpad-btn[data-button-value="rate"]',
                "edit_price"
            );
        }

        if ([true, 1, "1"].includes(
            pos.cart?.allow_discount_change
        )) {
            markAll(
                '.numpad-btn[data-button-value="discount_percentage"]',
                "apply_discount"
            );
        }

        const search =
            pos.item_selector?.search_field?.$input?.[0];

        if (search && !search.disabled) {
            mark(
                search.closest(".search-field"),
                "item_search"
            );
        }

        const customer =
            pos.cart?.customer_field?.$input?.[0];

        if (customer &&
            !customer.disabled &&
            !customer.readOnly) {
            mark(
                customer.closest(".customer-field"),
                "select_customer"
            );
        }

        for (const node of decorated) {
            if (!desired.has(node)) {
                node.removeAttribute(ATTR);
                decorated.delete(node);
            }
        }

        for (const [node, key] of desired) {
            if (node.getAttribute(ATTR) !== key) {
                node.setAttribute(ATTR, key);
            }
            decorated.add(node);
        }
    }

    function schedule() {
        if (!current || frame !== null) return;

        frame = root.requestAnimationFrame(() => {
            frame = null;
            refresh();
        });
    }

    function unmount() {
        observer?.disconnect();
        observer = null;

        if (frame !== null) {
            root.cancelAnimationFrame(frame);
            frame = null;
        }

        clear();
        current = null;
    }

    function mount(pos, config) {
        unmount();

        const host = pos?.wrapper?.[0];

        if (!host ||
            !ns.keyboard_shortcuts?.normalize(config).enabled) {
            return false;
        }

        current = {pos, config, host};

        observer = new MutationObserver(schedule);

        observer.observe(host, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["disabled", "readonly"]
        });

        refresh();

        return true;
    }

    ns.keyboard_labels = Object.freeze({
        mount,
        unmount,
        refresh,
        labelPlan
    });

})(globalThis);

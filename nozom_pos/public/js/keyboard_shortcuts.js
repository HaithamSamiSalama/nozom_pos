/* NOZOM Keyboard Shortcuts Engine v1 */
(function (root) {
    "use strict";

    const DEFAULTS = Object.freeze({
        F1: "new_invoice",
        F2: "item_search",
        F3: "select_customer",
        F4: "edit_quantity",
        F5: "edit_price",
        F6: "apply_discount",
        F7: "hold_invoice",
        F8: "recall_invoice",
        F9: "cash_payment",
        F10: "card_payment",
        F11: "payment_screen",
        F12: "reprint_last_invoice"
    });

    const ACTIONS = Object.freeze({
        none: "None",
        new_invoice: "New Invoice",
        item_search: "Item Search",
        select_customer: "Select Customer",
        edit_quantity: "Edit Quantity",
        edit_price: "Edit Price",
        apply_discount: "Apply Discount",
        hold_invoice: "Hold Invoice",
        recall_invoice: "Recall Invoice",
        cash_payment: "Cash Payment",
        card_payment: "Card Payment",
        payment_screen: "Payment Screen",
        reprint_last_invoice: "Reprint Last Invoice"
    });

    const KEYS = Object.freeze(Object.keys(DEFAULTS));
    const own = (obj, key) =>
        Object.prototype.hasOwnProperty.call(obj, key);

    function enabled(value) {
        return value === true || value === 1 || value === "1";
    }

    function normalize(config = {}) {
        const mapping = {};
        const errors = [];
        const seen = new Set();

        const raw = config.mapping ?? {};
        const valid = raw && typeof raw === "object" &&
            !Array.isArray(raw);
        const source = valid ? raw : {};

        if (!valid) {
            errors.push("Invalid mapping");
        }

        for (const key of KEYS) {
            const action = own(source, key)
                ? source[key] : DEFAULTS[key];

            if (!own(ACTIONS, action)) {
                errors.push(`Invalid action: ${key}`);
                mapping[key] = "none";
                continue;
            }

            if (action !== "none" && seen.has(action)) {
                errors.push(`Duplicate action: ${action}`);
                mapping[key] = "none";
                continue;
            }

            mapping[key] = action;

            if (action !== "none") seen.add(action);
        }

        return {
            enabled: enabled(config.enabled) && !errors.length,
            show_bar: enabled(config.show_bar),
            mapping,
            errors
        };
    }

    function keyFor(action, config) {
        const state = normalize(config);

        if (!state.enabled || action === "none") return "";

        return KEYS.find(
            key => state.mapping[key] === action
        ) || "";
    }

    function actionFor(key, config) {
        const state = normalize(config);

        if (!state.enabled || !KEYS.includes(key)) return null;

        const action = state.mapping[key];

        return action === "none" ? null : action;
    }

    function labelFor(label, action, config) {
        const key = keyFor(action, config);
        return key ? `${label} ${key}` : label;
    }

    function create(options = {}) {
        let state = normalize(options.config);
        let target = null;
        let preferredTarget = null;
        let busy = false;

        const actions = options.actions || {};

        function handle(event) {
            if (!state.enabled || event.defaultPrevented ||
                event.isComposing ||
                event.ctrlKey || event.altKey ||
                event.metaKey || event.shiftKey) {
                return false;
            }

            const action = actionFor(event.key, state);

            if (!action || !own(actions, action) ||
                typeof actions[action] !== "function") {
                return false;
            }

            // Require explicit application context approval.
            if (typeof options.canRun !== "function" ||
                options.canRun(action, event) !== true) {
                return false;
            }

            event.preventDefault();
            event.stopPropagation();

            // NOZOM_KEYBOARD_SAFETY_STAGE08C
            if (event.repeat || busy) return true;

            busy = true;

            Promise.resolve()
                .then(() => {
                    if (!state.enabled ||
                        actionFor(event.key, state) !== action ||
                        options.canRun(action, event) !== true) {
                        return;
                    }

                    return actions[action](event);
                })
                .catch(error => {
                    if (typeof options.onError === "function") {
                        options.onError(error, action);
                    } else {
                        console.error(
                            "NOZOM keyboard shortcut failed", error
                        );
                    }
                })
                .finally(() => { busy = false; });

            return true;
        }

        function detach() {
            preferredTarget = null;
            if (target) {
                target.removeEventListener("keydown", handle, true);
                target = null;
            }
        }

        function attach(nextTarget) {
            detach();
            preferredTarget = nextTarget;

            if (!nextTarget || !state.enabled) return false;

            target = nextTarget;
            target.addEventListener("keydown", handle, true);

            return true;
        }

        function configure(config) {
            const previous = preferredTarget;
            detach();
            state = normalize(config);

            if (previous) attach(previous);

            return normalize(state);
        }

        return Object.freeze({
            attach,
            detach,
            configure,
            handle,
            keyFor: action => keyFor(action, state),
            labelFor: (label, action) =>
                labelFor(label, action, state)
        });
    }

    const api = Object.freeze({
        DEFAULTS,
        ACTIONS,
        KEYS,
        normalize,
        keyFor,
        actionFor,
        labelFor,
        create
    });

    // Register the browser API even inside a CommonJS bundle.
    root.nozom_pos = root.nozom_pos || {};
    root.nozom_pos.keyboard_shortcuts = api;

    // Preserve CommonJS support for isolated tests.
    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
})(typeof globalThis !== "undefined" ? globalThis : this);

/* NOZOM POS interactive function-key bar */
(function (root) {
    "use strict";

    const ns = root.nozom_pos = root.nozom_pos || {};

    let current = null;
    let observer = null;
    let timer = null;
    let frame = null;

    function buildPlan(config) {
        const api = ns.keyboard_shortcuts;
        if (!api) return [];

        const normalized = api.normalize(config);

        if (!normalized.enabled ||
            ![true, 1, "1"].includes(config?.show_bar)) {
            return [];
        }

        return api.KEYS.map(key => ({
            key,
            action: normalized.mapping[key],
            label: api.ACTIONS[normalized.mapping[key]]
        })).filter(row =>
            row.action &&
            row.action !== "none" &&
            row.label
        );
    }

    function translate(label) {
        return typeof root.__ === "function"
            ? root.__(label)
            : label;
    }

    function refresh() {
        if (!current) return;

        const {host, element, bridge, buttons} = current;

        if (!host.isConnected) {
            unmount();
            return;
        }

        for (const row of buttons) {
            let allowed = false;

            try {
                allowed = bridge.canRun(row.action) === true;
            } catch (error) {
                allowed = false;
            }

            if (row.button.disabled === allowed) {
                row.button.disabled = !allowed;
            }

            const label = translate(row.label);

            if (row.text.textContent !== label) {
                row.text.textContent = label;
                row.button.title = label + " (" + row.key + ")";
                row.button.setAttribute(
                    "aria-label",
                    row.button.title
                );
            }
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

        if (timer !== null) {
            root.clearInterval(timer);
            timer = null;
        }

        if (frame !== null) {
            root.cancelAnimationFrame(frame);
            frame = null;
        }

        if (current?.host) {
            current.host.classList.remove(
                "nozom-keyboard-bar-mounted"
            );
        }

        current?.element?.remove();
        current = null;
    }

    function mount(pos, config, bridge) {
        unmount();

        const plan = buildPlan(config);

        if (!plan.length ||
            typeof bridge?.canRun !== "function" ||
            typeof bridge?.execute !== "function") {
            return false;
        }

        const host = pos?.$components_wrapper?.[0];

        if (!host || !host.parentNode) {
            return false;
        }

        const element = document.createElement("div");

        element.className = "nozom-keyboard-bar";
        element.setAttribute("role", "group");
        element.setAttribute(
            "aria-label",
            translate("Keyboard Shortcuts")
        );

        const buttons = [];

        for (const row of plan) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "nozom-keyboard-bar-button";
            button.disabled = true;

            const key = document.createElement("span");
            key.className = "nozom-keyboard-bar-key";
            key.textContent = row.key;
            key.dir = "ltr";

            const text = document.createElement("span");
            text.className = "nozom-keyboard-bar-label";
            text.textContent = translate(row.label);

            button.append(key, text);

            button.addEventListener("mousedown", event => {
                event.preventDefault();
            });

            button.addEventListener("click", event => {
                event.preventDefault();

                if (!current ||
                    button.disabled ||
                    bridge.canRun(row.action) !== true) {
                    return;
                }

                bridge.execute(row.key);
                schedule();
            });

            element.appendChild(button);

            buttons.push({
                ...row,
                button,
                text
            });
        }

        host.parentNode.insertBefore(
            element,
            host.nextSibling
        );

        host.classList.add("nozom-keyboard-bar-mounted");

        current = {
            host,
            element,
            bridge,
            buttons
        };

        observer = new MutationObserver(schedule);

        observer.observe(host, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: [
                "class",
                "style",
                "disabled",
                "readonly",
                "aria-disabled"
            ]
        });

        // Refresh state changes that do not mutate the DOM.
        timer = root.setInterval(() => {
            if (current && !document.hidden) {
                refresh();
            }
        }, 750);

        refresh();

        return true;
    }

    ns.keyboard_bar = Object.freeze({
        buildPlan,
        mount,
        unmount,
        refresh
    });

})(globalThis);

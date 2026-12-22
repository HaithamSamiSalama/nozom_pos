const assert = require("node:assert/strict");
const k = require("../public/js/keyboard_shortcuts.js");

function check(name, fn) {
    fn();
    console.log("PASS: " + name);
}

const active = {enabled: true};

check("All twelve function keys", () => {
    assert.equal(k.KEYS.length, 12);
    assert.equal(k.actionFor("F1", active), "new_invoice");
    assert.equal(k.actionFor("F12", active), "reprint_last_invoice");
});

check("Disabled by default", () => {
    assert.equal(k.actionFor("F1", {}), null);
});

check("Explicit disabled state", () => {
    assert.equal(k.actionFor("F1", {enabled: "0"}), null);
});

check("Frappe checkbox compatibility", () => {
    assert.equal(k.actionFor("F1", {enabled: "1"}), "new_invoice");
});

check("None removes binding", () => {
    const config = {enabled: true, mapping: {F1: "none"}};
    assert.equal(k.actionFor("F1", config), null);
    assert.equal(k.keyFor("new_invoice", config), "");
});

check("Multiple None values allowed", () => {
    assert.equal(k.normalize({
        enabled: true,
        mapping: {F1: "none", F2: "none"}
    }).errors.length, 0);
});

check("Duplicate functions rejected", () => {
    const result = k.normalize({
        enabled: true,
        mapping: {F2: "new_invoice"}
    });
    assert.equal(result.enabled, false);
    assert.ok(result.errors.length);
});

check("Unknown functions rejected", () => {
    assert.equal(k.normalize({
        enabled: true,
        mapping: {F1: "unknown"}
    }).enabled, false);
});

check("Arabic button label", () => {
    assert.equal(
        k.labelFor("فاتورة جديدة", "new_invoice", active),
        "فاتورة جديدة F1"
    );
});

check("English button label", () => {
    assert.equal(
        k.labelFor("New Invoice", "new_invoice", active),
        "New Invoice F1"
    );
});

check("Disabled label remains unchanged", () => {
    assert.equal(
        k.labelFor("New Invoice", "new_invoice", {}),
        "New Invoice"
    );
});

check("Dynamic reassignment", () => {
    const config = {
        enabled: true,
        mapping: {F1: "item_search", F2: "new_invoice"}
    };
    assert.equal(k.keyFor("new_invoice", config), "F2");
});

check("Disabled settings retain mapping", () => {
    const state = k.normalize({
        enabled: false,
        mapping: {F1: "none"}
    });
    assert.equal(state.mapping.F1, "none");
});

check("Independent profile configuration", () => {
    const a = {enabled: true, mapping: {F1: "none"}};
    const b = {enabled: true};
    assert.equal(k.actionFor("F1", a), null);
    assert.equal(k.actionFor("F1", b), "new_invoice");
});

function event(extra = {}) {
    return {
        key: "F1",
        preventDefault() { this.prevented = true; },
        stopPropagation() {},
        ...extra
    };
}

async function runtimeTests() {
    let calls = 0;

    const engine = k.create({
        config: active,
        actions: {new_invoice: () => { calls++; }},
        canRun: () => true
    });

    check("Repeated approved key consumed", () => {
        assert.equal(engine.handle(event({repeat: true})), true);
    });

    check("Modified key ignored", () => {
        assert.equal(engine.handle(event({ctrlKey: true})), false);
    });

    check("Barcode Enter unaffected", () => {
        assert.equal(engine.handle(event({key: "Enter"})), false);
    });

    check("Unregistered action ignored", () => {
        assert.equal(engine.handle(event({key: "F2"})), false);
    });

    check("Missing context guard blocks action", () => {
        const guarded = k.create({
            config: active,
            actions: {new_invoice: () => { calls++; }}
        });
        assert.equal(guarded.handle(event()), false);
    });

    check("Denied context blocks action", () => {
        const guarded = k.create({
            config: active,
            actions: {new_invoice: () => { calls++; }},
            canRun: () => false
        });
        assert.equal(guarded.handle(event()), false);
    });

    check("Valid key consumed", () => {
        const e = event();
        assert.equal(engine.handle(e), true);
        assert.equal(e.prevented, true);
    });

    engine.handle(event());

    await new Promise(resolve => setImmediate(resolve));

    check("Concurrent execution prevented", () => {
        assert.equal(calls, 1);
    });

    check("Listener lifecycle", () => {
        const listeners = new Set();
        const target = {
            addEventListener(type, fn) { listeners.add(fn); },
            removeEventListener(type, fn) { listeners.delete(fn); }
        };
        engine.attach(target);
        engine.attach(target);
        assert.equal(listeners.size, 1);
        engine.detach();
        assert.equal(listeners.size, 0);
    });

    check("Runtime disable", () => {
        engine.configure({enabled: false});
        assert.equal(engine.handle(event()), false);
    });

    console.log("PASS: All isolated keyboard engine tests");
}

runtimeTests().catch(error => {
    console.error(error);
    process.exitCode = 1;
});

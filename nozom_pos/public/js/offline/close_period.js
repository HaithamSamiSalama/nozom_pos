/**
 * POS Stage 03C — open/close period UI delegates to Core shared components.
 * Preserves POS behavior (controller.prepare_app_defaults, i18n, cancel → POS desk).
 * No dual UI implementation.
 */
frappe.provide("nozom_pos");

nozom_pos.close_period = (() => {
	function core() {
		return window.nozom_core && nozom_core.commerce && nozom_core.commerce._period;
	}

	function ensure() {
		const p = core();
		if (!p) {
			frappe.msgprint(__("Shared period UI is unavailable. Refresh Desk and retry."));
			return null;
		}
		if (!window.nozom_pos.cash_denom && window.nozom_core?.commerce?.cash_denom) {
			nozom_pos.cash_denom = nozom_core.commerce.cash_denom;
		}
		return p;
	}

	function open(controller) {
		const p = ensure();
		if (!p) return;
		nozom_core.commerce._period_cancel_href = "/desk/nozom-pos";
		return p.open(controller);
	}

	function open_period_popup(controller, opts = {}) {
		const p = ensure();
		if (!p) return;
		nozom_core.commerce._period_cancel_href = "/desk/nozom-pos";
		return p.open_period_popup(controller, {
			...opts,
			cancel_href: "/desk/nozom-pos",
		});
	}

	function print_closing(closing, preview) {
		const p = ensure();
		if (!p) return;
		return p.print_closing(closing, preview);
	}

	function build_report_html(closing, preview) {
		const p = ensure();
		if (!p) return "";
		return p.build_report_html(closing, preview);
	}

	return { open, open_period_popup, print_closing, build_report_html };
})();

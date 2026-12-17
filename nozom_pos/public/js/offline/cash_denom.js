frappe.provide("nozom_pos");

/**
 * POS Stage 03C — cash denomination helpers come from Core.
 * No dual implementation: reuse nozom_core.commerce.cash_denom.
 */
(function bind_core_cash_denom() {
	function bind() {
		if (window.nozom_core?.commerce?.cash_denom) {
			nozom_pos.cash_denom = nozom_core.commerce.cash_denom;
			return true;
		}
		return false;
	}
	if (!bind()) {
		// Core desk assets load before POS bundle on Market-only sites; on POS
		// pages Core app_include_js still loads first. Retry once for race safety.
		setTimeout(bind, 0);
	}
})();

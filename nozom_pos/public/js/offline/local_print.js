frappe.provide("nozom_pos.offline");

/**
 * Offline receipt / kitchen printing entrypoints.
 *
 * Stage 34: no independent hardcoded visual template.
 * Renders the authorized POS Profile Print Format package via print_engine
 * and routes through the central print router when available.
 */
nozom_pos.offline.local_print = (() => {
	function payment_status(tx) {
		const total = flt(tx.rounded_total) || flt(tx.grand_total);
		const paid = flt(tx.paid_amount);
		const outstanding = flt(tx.outstanding_amount);
		if (outstanding <= 0.0001 && paid + 0.0001 >= total) return __("Paid");
		if (paid <= 0.0001) return __("Unpaid");
		return __("Partially Paid");
	}

	async function open_print_window(title, body_html) {
		// Legacy helper retained for non-invoice prints (e.g. closing report).
		const w = window.open("", "_blank", "width=420,height=640");
		if (!w) {
			frappe.msgprint(__("Please allow pop-ups to print."));
			return { ok: false, reason: "popup_blocked" };
		}
		w.document.open();
		w.document.write(`<!DOCTYPE html><html><head><title>${frappe.utils.escape_html(
			cstr(title || "")
		)}</title>
			<style>
				body{font-family:Arial,"Noto Sans Arabic",sans-serif;font-size:13px;margin:12px;color:#000000}
				@media print{body{margin:0}}
/* NOZOM_PURE_BLACK_PRINT_V1 */

body {
    color: #000000 !important;
    background-color: #ffffff !important;
    opacity: 1 !important;
}

body *:not(img):not(svg):not(svg *) {
    color: #000000 !important;
    -webkit-text-fill-color: #000000 !important;
    border-color: #000000 !important;
    opacity: 1 !important;
    text-shadow: none !important;
}

@media print {
    body {
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
    }
}
			</style></head><body>${body_html}</body></html>`);
		w.document.close();
		try {
			if (nozom_pos.offline.print_engine?.wait_for_assets) {
				await nozom_pos.offline.print_engine.wait_for_assets(w);
			}
			w.focus();
			w.print();
		} catch (e) {
			return { ok: false, reason: String(e.message || e), dialog_opened: true };
		}
		return { ok: true, dialog_opened: true, physical_output_claimed: false };
	}

	async function print_receipt(tx) {
		if (!tx) return { ok: false, reason: "missing_tx" };
		const router = nozom_pos.printing;
		if (router?.print_offline_snapshot) {
			return router.print_offline_snapshot({
				tx,
				kitchen: false,
				settings: window.cur_pos?.settings,
			});
		}
		return nozom_pos.offline.print_engine.print_snapshot(tx, { kitchen: false });
	}

	async function print_kitchen(tx) {
		if (!tx) return { ok: false, reason: "missing_tx" };
		const router = nozom_pos.printing;
		if (router?.print_offline_snapshot) {
			return router.print_offline_snapshot({
				tx,
				kitchen: true,
				settings: window.cur_pos?.settings,
			});
		}
		return nozom_pos.offline.print_engine.print_snapshot(tx, { kitchen: true });
	}

	return {
		print_receipt,
		print_kitchen,
		payment_status,
		open_print_window,
	};
})();

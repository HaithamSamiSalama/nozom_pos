frappe.provide("nozom_pos");

/**
 * Close Period popup — cash denomination count + ERPNext closing lifecycle.
 * Post-close actions: Exit Desktop / Logout / Open New / Print.
 */
nozom_pos.close_period = (() => {
	const cd = () => nozom_pos.cash_denom;
	let dialog = null;
	let state = null;
	let close_request_active = false;

	function esc(v) {
		return frappe.utils.escape_html(cstr(v || ""));
	}

	function money(amount, currency) {
		return cd()?.money?.(amount, currency) || String(flt(amount));
	}

	function is_online() {
		return !window.nozom_pos?.offline?.network || nozom_pos.offline.network.is_online();
	}

	async function pending_counts() {
		let pending_sales = 0;
		let local_drafts = 0;
		try {
			const counts = await nozom_pos.offline?.tx_queue?.counts?.();
			pending_sales = cint(counts?.queued) + cint(counts?.syncing) + cint(counts?.conflicts);
		} catch (e) {
			pending_sales = 0;
		}
		try {
			const drafts = await nozom_pos.offline?.draft_store?.list?.({
				pos_profile: state?.controller?.pos_profile || "",
			});
			local_drafts = (drafts || []).length;
		} catch (e) {
			local_drafts = 0;
		}
		return { pending_sales, local_drafts };
	}

	function denom_qty(denom) {
		return cd().qty_of(state.denoms, denom);
	}

	function denom_amount(denom) {
		return cd().amount_of(state.denoms, denom);
	}

	// NOZOM STAGE40 DIRECT COUNT — total is explicit, not a fabricated denomination.
	function valid_direct_total() {
		const value = String(state.direct_total || "").trim();
		return /^(?:\d{1,9})(?:\.\d{0,2})?$/.test(value) && Number.isFinite(Number(value));
	}

	function actual_cash() {
		return state.count_mode === "total" ? (valid_direct_total() ? flt(state.direct_total, 2) : 0) : cd().total(state.denoms);
	}

	function cash_payload() {
		return state.count_mode === "total" ? null : cd().payload(state.denoms);
	}

	function payment_payload(preview) {
		preview = preview || {};
		const actual = actual_cash();
		const cash_modes = preview.cash?.modes || [];
		const primary = cash_modes[0];
		return (preview.payments || []).map((p) => {
			let closing = flt(p.expected_amount);
			if (primary && p.mode_of_payment === primary) {
				closing = actual;
			} else if (cash_modes.includes(p.mode_of_payment) && p.mode_of_payment !== primary) {
				closing = flt(p.expected_amount);
			}
			return {
				mode_of_payment: p.mode_of_payment,
				opening_amount: flt(p.opening_amount),
				expected_amount: flt(p.expected_amount),
				closing_amount: closing,
				difference: closing - flt(p.expected_amount),
			};
		});
	}

	function keypad_html() {
		return cd().keypad_html();
	}

	function denom_rows_html() {
		return cd().denom_cols_html(state.denoms, state.selected_denom, state.preview.currency);
	}

	// NOZOM PRIOR PERIOD CASHFLOW DISPLAY — STAGE 9
	function prior_collections_text(en, ar) {
		const lang = String(nozom_pos.i18n?.get?.() || frappe.boot?.lang || frappe?.session?.user_lang || "").toLowerCase();
		return lang.startsWith("ar") ? ar : __(en);
	}

	function prior_cashflow_html(preview) {
		const cf = preview?.prior_period_cashflow;
		if (!cf) return ""; // older server: preserve existing UI
		const currency = preview.currency;
		const unavailable = cf.reason === "COLLECTION_SCHEMA_NOT_MIGRATED";
		const verified = cf.ready_for_closing_reconciliation === true;
		const status = unavailable
			? prior_collections_text("Previous-period collection ledger is not installed yet.", "سجل تحصيلات الفترات السابقة غير متاح بعد.")
			: verified
				? prior_collections_text("Read-only preview. Not included in expected closing amounts.", "معاينة فقط — غير مُدرجة في المبالغ المتوقعة للإقفال.")
				: prior_collections_text("Previous-period collections require review. Not included in expected closing amounts.", "تحصيلات الفترات السابقة تحتاج مراجعة — غير مُدرجة في المبالغ المتوقعة للإقفال.");
		const rows = verified
			? (Array.isArray(cf.by_mode) ? cf.by_mode : []).map((row) => `
				<div class="nz-sum-row"><span>${esc(__(row.mode_of_payment))}</span>
				<strong dir="ltr">${money(row.prior_period_collections, currency)}</strong></div>`).join("")
			: "";
		return `
			<div class="nozom-close-section nozom-prior-collections-preview" data-read-only="true">
				<div class="nozom-close-section__title">${esc(prior_collections_text("Previous-Period Collections", "تحصيلات مبيعات فترات سابقة"))}</div>
				${verified ? "" : `<div class="nz43-warning" role="status">${esc(status)}</div>`}
				${rows}
				${verified ? `<div class="nz-sum-row"><span>${esc(prior_collections_text("Previous-period receipts", "إجمالي التحصيلات السابقة"))}</span><strong dir="ltr">${money(cf.prior_period_collections, currency)}</strong></div>` : ""}
			</div>`;
	}
	// END NOZOM PRIOR PERIOD CASHFLOW DISPLAY — STAGE 9

	function summary_side_html(preview) {
        const currency = preview.currency;
        const sales = preview.sales || {};
        const L = (en, ar) => esc(prior_collections_text(en, ar));
        // This is the server-provided aggregate taxes/charges; not an independently calculated VAT return.
        const taxTotal = sales.taxes;
        const tile = (label, number, kind = '') => `<div class="nz46-tile ${kind}"><span>${label}</span><strong dir="ltr">${money(number, currency)}</strong></div>`;
        return `<div class="nz46-sales-strip" aria-label="${L('Sales summary', 'ملخص المبيعات')}">
            ${tile(L('Sales', 'المبيعات'), sales.gross_sales, 'nz46-sales')}
            ${tile(L('Discount', 'الخصم'), sales.discount, 'nz46-discount')}
            ${tile(L('Net Sales', 'الصافي'), sales.net_sales, 'nz46-net')}
            ${tile(L('Taxes / VAT', 'الضرائب / VAT'), taxTotal, 'nz46-tax')}
        </div>
        <div class="nz46-wide nz46-grand" aria-label="${L('Final sales total', 'إجمالي المبيعات النهائي')}">
            <span>${L('Final sales total', 'إجمالي المبيعات النهائي')}</span>
            <strong dir="ltr">${money(sales.grand_total, currency)}</strong>
        </div>
        <div class="nz46-mini-strip">
            ${tile(L('Returns', 'المرتجعات'), sales.returns, 'nz46-returns')}
            <div class="nz46-tile nz46-invoices"><span>${L('Invoices', 'الفواتير')}</span><strong>${cint(preview.invoice_count)}</strong></div>
        </div>`;
    }

    function right_side_html(preview) {
        const currency = preview.currency;
        const L = (en, ar) => esc(prior_collections_text(en, ar));
        const sales = preview.sales || {};
        const cash = preview.cash || {};
        const opening = preview.opening || {};
        const session = preview.session || {};
        const payments = preview.payments || [];
        const cf = preview?.prior_period_cashflow;
        const verified = cf?.ready_for_closing_reconciliation === true;
        // Existing payment rows are ONLY receipts for this period; prior-period preview stays separate.
        const paid = payments.reduce((sum, p) => sum + flt(p.expected_amount), 0);
        const paymentTile = (label, value) => `<div class="nz46-tile nz46-payment"><span>${label}</span><strong dir="ltr">${money(value, currency)}</strong></div>`;
        const modes = payments.map(p => paymentTile(esc(__(p.mode_of_payment)), p.expected_amount)).join('');
        const prior = verified && cf ? flt(cf.prior_period_collections) : 0;
        const priorBlock = verified ? `<div class="nz46-prior"><span>${L('Previous-period receipts (preview)', 'تحصيلات فترات سابقة (معاينة)')}</span><strong dir="ltr">${money(prior, currency)}</strong></div>` : '';
        const warning = cf && !verified ? `<div class="nz46-warning" role="status">${L('Previous-period receipts require review', 'تحصيلات سابقة تحتاج مراجعة')}</div>` : '';
        const actual = actual_cash();
        const diff = actual - flt(expected_cash_for_display(preview));
        const openingCash = flt(cash.opening_cash != null ? cash.opening_cash : session.opening_cash_total);
        const stat = (label, value, cls = '') => `<div class="nz46-stat ${cls}"><span>${label}</span><strong dir="ltr">${value}</strong></div>`;
        const pretty = (date) => date ? esc(frappe.datetime.str_to_user(date)) : '—';
        const denominationNote = cash.opening_denominations_available === false || session.denominations_available === false
            ? `<div class="nz46-warning">${esc(cash.opening_denomination_message || session.opening_denomination_message || __('Opening denomination details unavailable'))}</div>` : '';
        return `<div class="nz46-wide nz46-receipts" aria-label="${L('Total receipts', 'إجمالي المقبوضات')}">
                <span>${L('Total receipts', 'إجمالي المقبوضات')}</span>
                <strong dir="ltr">${money(paid,currency)}</strong>
            </div>
            <div class="nz46-payment-strip" aria-label="${L('Payment methods', 'وسائل الدفع')}">
                ${modes || paymentTile(L('Payments', 'المدفوعات'), 0)}
            </div>
            ${priorBlock}${warning}
            <div class="nz46-cash-reconciliation" aria-label="${L('Cash reconciliation', 'مطابقة النقدية')}">
                ${stat(L('Opening Cash', 'نقدية الافتتاح'), money(openingCash,currency))}
                ${stat(L('Cash Sales', 'مبيعات نقدية'), money(cash.cash_sales,currency))}
                ${stat(L('Expected Cash', 'النقدية المتوقعة'), money(expected_cash_for_display(preview),currency))}
                <div class="nz46-stat nz46-actual"><span>${L('Actual Cash', 'النقدية الفعلية')}</span><strong class="nozom-close-actual" dir="ltr">${money(actual,currency)}</strong></div>
                <div class="nz46-stat"><span>${L('Difference', 'الفرق')}</span><strong class="nozom-close-diff ${diff < -0.0001 ? 'is-neg' : diff > 0.0001 ? 'is-pos' : ''}" dir="ltr">${money(diff,currency)}</strong></div>
                ${denominationNote}
            </div>
            <div class="nz46-session" aria-label="${L('Session details', 'بيانات الوردية')}">
                ${stat(L('Opening Entry', 'قيد الفتح'), esc(opening.name || session.opening_entry || '—'))}
                ${stat(L('Cashier', 'الكاشير'), esc(opening.user || session.cashier || '—'))}
                ${stat(L('POS Profile', 'نقطة البيع'), esc(opening.pos_profile || session.profile || '—'))}
                ${stat(L('Opening Time', 'وقت الفتح'), pretty(opening.period_start_date || session.opening_time))}
                ${stat(L('Closing Time', 'وقت الإقفال'), pretty(preview.period_end_date))}
            </div>`;
    }

    // STAGE47: Dashboard cards are presentation-only. Amounts originate from closing preview.
	// NOZOM STAGE80 — verified prior cash in displayed expected cash
	// Read-only dashboard calculation. Native closing amounts and posting remain server-owned.
	function expected_cash_for_display(preview) {
		const cash = preview?.cash || {};
		const nativeExpected = Number(cash.expected_cash);
		if (!Number.isFinite(nativeExpected)) return cash.expected_cash;
		const cf = preview?.prior_period_cashflow;
		if (cf?.ready_for_closing_reconciliation !== true || !Array.isArray(cf.by_mode)) return nativeExpected;
		const cashModes = new Set(Array.isArray(cash.modes) ? cash.modes : []);
		let priorCash = 0;
		const seen = new Set();
		for (const row of cf.by_mode) {
			const mode = row?.mode_of_payment;
			if (!cashModes.has(mode)) continue;
			if (seen.has(mode)) return nativeExpected; // inconsistent evidence: never double-count
			seen.add(mode);
			const amount = Number(row?.prior_period_collections);
			if (!Number.isFinite(amount) || amount < 0) return nativeExpected;
			priorCash += amount;
		}
		return Math.round((nativeExpected + priorCash) * 100) / 100;
	}
	// END NOZOM STAGE80

    function stage47_dashboard_html(preview) {
        const currency = preview.currency;
        const sales = preview.sales || {};
        const cash = preview.cash || {};
        const opening = preview.opening || {};
        const session = preview.session || {};
        const payments = preview.payments || [];
        const cf = preview.prior_period_cashflow;
        const verified = cf?.ready_for_closing_reconciliation === true;
        const L = (en, ar) => esc(prior_collections_text(en, ar));
        const fmt = (value) => money(value, currency);
        const tile = (label, val, cls = '') => `<div class="nz47-tile ${cls}"><span>${label}</span><strong dir="ltr">${val}</strong></div>`;
        const metric = (label, value, cls = '') => tile(label, fmt(value), cls);
        const group = (label, value, cls = '') => `<div class="nz47-feature ${cls}"><span>${label}</span><strong dir="ltr">${fmt(value)}</strong></div>`;
        const pretty = (date) => date ? esc(frappe.datetime.str_to_user(date)) : '—';
        const paid = payments.reduce((sum, row) => sum + flt(row.expected_amount), 0);
        const prior = verified ? flt(cf.prior_period_collections) : null;
        const actual = actual_cash();
        const difference = actual - flt(expected_cash_for_display(preview));
        const paymentModes = payments.map(row => metric(esc(__(row.mode_of_payment)), row.expected_amount, 'nz47-payment')).join('');
        const priorMethods = verified && Array.isArray(cf.by_mode) ? cf.by_mode.map(row => metric(esc(__(row.mode_of_payment)), row.prior_period_collections, 'nz47-payment')).join('') : '';
        const warning = cf && !verified ? `<div class="nz47-warning" role="status">${L('Previous-period collections require review and are not included in closing.', 'تحصيلات الفترات السابقة تحتاج مراجعة ولم تُدرج في الإقفال.')}</div>` : '';
        const denominationWarning = cash.opening_denominations_available === false || session.denominations_available === false
            ? `<div class="nz47-warning" role="status">${esc(cash.opening_denomination_message || session.opening_denomination_message || __('Opening denomination details unavailable'))}</div>` : '';
        const info = (label, value) => `<div class="nz47-info"><span>${label}</span><strong>${value}</strong></div>`;
        // Sales and cash receipts are separate concepts; no false accounting equation is displayed.
        return `<section class="nz47-board" aria-label="${L('Closing dashboard', 'لوحة إقفال الفترة')}">
            <div class="nz47-top">
                <div class="nz47-sales-tiles">
                    ${metric(L('Sales', 'المبيعات'), sales.gross_sales, 'nz47-sales')}
                    ${metric(L('Discount', 'الخصم'), sales.discount, 'nz47-discount')}
                    ${metric(L('Net sales', 'الصافي'), sales.net_sales, 'nz47-net')}
                    ${metric(L('Taxes and charges', 'الضرائب والرسوم'), sales.taxes, 'nz47-tax')}
                    ${tile(L('Invoices', 'عدد الفواتير'), cint(preview.invoice_count), 'nz47-invoices')}
                </div>
                ${group(L('Final sales total', 'إجمالي المبيعات'), sales.grand_total, 'nz47-primary')}
            </div>
            <div class="nz47-payment-section">
                <div class="nz47-returns">${metric(L('Returns', 'المرتجعات'), sales.returns, 'nz47-return')}</div>
                <div class="nz47-method-block">
                    <div class="nz47-methods">${paymentModes || metric(L('Sales receipts', 'تسديدات المبيعات'), 0, 'nz47-payment')}</div>
                    <div class="nz47-methods nz47-prior-methods">${priorMethods || `<div class="nz47-placeholder">${L('Previous-period receipts are not available for reconciliation yet', 'التحصيلات السابقة غير متاحة للمطابقة بعد')}</div>`}</div>
                </div>
                <div class="nz47-features">
                    ${group(L('Sales receipts', 'تسديدات المبيعات'), paid, 'nz47-primary')}
                    ${verified ? group(L('Earlier-period collections (preview only)', 'تسديدات فترات سابقة'), prior, 'nz47-prior') : `<div class="nz47-feature nz47-prior" aria-label="${L('Previous period collections not yet verified', 'التحصيلات السابقة غير معتمدة')}"><span>${L('Previous-period collections', 'تسديدات فترات سابقة')}</span><strong>—</strong></div>`}
                </div>
            </div>
            ${warning}${denominationWarning}
            <div class="nz47-reconciliation" aria-label="${L('Cash reconciliation', 'مطابقة النقدية')}">
                ${metric(L('Opening cash', 'نقدية الافتتاح'), cash.opening_cash != null ? cash.opening_cash : session.opening_cash_total, 'nz47-opening')}
                ${metric(L('Cash sales', 'المبيعات النقدية'), cash.cash_sales, 'nz47-sales-cash')}
                ${metric(L('Expected cash', 'النقدية المتوقعة'), expected_cash_for_display(preview), 'nz47-expected')}
                <div class="nz47-tile nz47-actual"><span>${L('Actual cash', 'النقدية الفعلية')}</span><strong class="nozom-close-actual" dir="ltr">${fmt(actual)}</strong></div>
                <div class="nz47-tile nz47-difference"><span>${L('Difference', 'الفرق')}</span><strong class="nozom-close-diff ${difference < -0.0001 ? 'is-neg' : difference > 0.0001 ? 'is-pos' : ''}" dir="ltr">${fmt(difference)}</strong></div>
            </div>
            <div class="nz47-info-strip">
                ${info(L('Opening time', 'وقت فتح الفترة'), pretty(opening.period_start_date || session.opening_time))}
                ${info(L('Cashier', 'الكاشير'), esc(opening.user || session.cashier || '—'))}
                ${info(L('POS profile', 'نقطة البيع'), esc(opening.pos_profile || session.profile || '—'))}
                ${info(L('Closing time', 'وقت إقفال الفترة'), pretty(preview.period_end_date))}
                ${info(L('Opening entry', 'قيد الفتح'), esc(opening.name || session.opening_entry || '—'))}
            </div>
        </section>`;
    }

	function cash_count_panel(preview) {
		const ar = String(nozom_pos.i18n?.get?.() || frappe.boot?.lang || "").toLowerCase().startsWith("ar");
		const t = (en, arabic) => esc(ar ? arabic : __(en));
		return `
			<div class="nozom-close-section nozom-close-count nz40-count" dir="${ar ? "rtl" : "ltr"}">
				<div class="nozom-close-section__title">${t("Cash Count", "جرد النقدية")}</div>

				<div class="nz40-denom-panel"><div class="nozom-denom-list">${denom_rows_html()}</div></div>
				<div class="nz40-direct-panel" hidden>
					<label for="nz40-direct-cash">${t("Counted cash amount (AED)", "إجمالي النقدية الموجودة بالدرج")}</label>
					<input id="nz40-direct-cash" class="nz40-direct-input" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" dir="ltr" value="" placeholder="0.00" aria-describedby="nz40-direct-help" />
					<div id="nz40-direct-help" class="nz40-help">${t("Use your keyboard or the touch keypad. No denomination breakdown will be recorded.", "اكتب المبلغ بالكيبورد أو لوحة الأرقام. لن تُسجّل فئات عملات في هذا الوضع.")}</div>

				</div>
			</div>
		`;
	}

	function main_html(preview, meta) {
		const can_close = meta.online && meta.pending_sales <= 0;
		const dir = String(nozom_pos.i18n?.get?.() || frappe.boot?.lang || "").toLowerCase().startsWith("ar") ? "rtl" : "ltr";
		return `
			<div class="nozom-close-period nz40-close-period">
				<style>
				.nz40-close-period{max-height:calc(100vh - 140px);overflow:auto;padding:5px 3px 10px}
			.nz40-close-period .nz40-grid{direction:ltr;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.16fr);gap:12px;align-items:start}
				.nz40-close-period .nz40-summary,.nz40-close-period .nz40-cash{min-width:0;display:flex;flex-direction:column;gap:8px}
				.nz40-close-period .nz40-summary .nozom-close-section,.nz40-close-period .nz40-cash .nozom-close-section{margin:0}
				.nz40-close-period .nz40-mode-switch{display:grid;grid-template-columns:1fr 1fr;gap:7px;margin:7px 0 10px}
				.nz40-close-period .nz40-mode{border:1px solid #bfc5cd;background:#f8fafc;border-radius:10px;font-weight:700;min-height:44px;padding:7px}
				.nz40-close-period .nz40-mode.is-active{background:#e1effe;border-color:#2563eb;color:#1d4ed8}
				.nz40-close-period .nz40-direct-panel[hidden],.nz40-close-period .nz40-denom-panel[hidden],.nz40-close-period .nz40-error[hidden]{display:none!important}
				.nz40-close-period .nz40-direct-panel{padding:8px 2px 12px}
				.nz40-close-period .nz40-direct-panel label{font-weight:700;display:block;margin-bottom:8px}
				.nz40-close-period .nz40-direct-input{width:100%;height:70px;border:2px solid #94a3b8;border-radius:12px;text-align:center;font-size:2rem;font-weight:800;background:white;color:#111827}
				.nz40-close-period .nz40-direct-input:focus{outline:3px solid #93c5fd;border-color:#2563eb}
				.nz40-close-period .nz40-help{color:#596579;margin-top:8px;font-size:12px;line-height:1.5}
				.nz40-close-period .nz40-error{color:#b91c1c;font-size:13px;margin-top:6px}
				.nz40-close-period .nz40-cash .nozom-close-keypad-card{padding:8px}
				.nz40-close-period .nz40-cash .nozom-close-key{min-height:52px}
				.nz40-close-period .nz40-decimal{height:42px;min-width:75px;margin-top:5px;border:1px solid #94a3b8;border-radius:8px;background:#f8fafc;font-size:20px;font-weight:700}
				.nz40-close-period .nz40-decimal[hidden]{display:none!important}
				.nz40-close-period .nz40-cash .nozom-close-total-box{min-height:90px;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:12px}
				.nz40-close-period .nz40-cash .nozom-close-total-box__value{font-size:1.65rem}
				.nz40-close-period .nozom-close-actions--bottom{display:flex;justify-content:center;gap:12px;padding-top:12px}
				.nz40-close-period .nozom-close-actions--bottom button{min-height:54px;min-width:160px}



                /* NOZOM STAGE44 SALES RECEIPTS CARDS AND DIRECT CASH FOCUS */
                .nz40-close-period .nz40-summary{gap:8px!important}
                .nz40-close-period .nz40-summary>.nz44-card{padding:10px 12px!important;border:1px solid #dce5ec!important;border-radius:13px!important;box-shadow:0 2px 7px rgba(15,23,42,.04)!important;background:#fff!important}
                .nz40-close-period .nz40-summary>.nz44-sales{background:#edfaf2!important;border-color:#afe0c0!important}
                .nz40-close-period .nz40-summary>.nz44-receipts{background:#eff6ff!important;border-color:#c7dcfa!important}
                .nz40-close-period .nz40-summary>.nz44-cash-summary{background:#fbfcfe!important}
                .nz40-close-period .nz44-card-heading{font-size:12px;font-weight:800;color:#334155;margin-bottom:4px}
                .nz40-close-period .nz44-sales .nz44-card-heading{color:#166534}
                .nz40-close-period .nz44-hero{font-size:23px;font-weight:850;color:#14532d;line-height:1.2;text-align:start;margin-bottom:8px;font-variant-numeric:tabular-nums}
                .nz40-close-period .nz44-receipts .nz44-hero{color:#1d4ed8}
                .nz40-close-period .nz44-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px 9px}
                .nz40-close-period .nz44-metric{min-width:0;display:flex;flex-direction:column;gap:1px;padding:5px 7px;background:rgba(255,255,255,.7);border-radius:7px}
                .nz40-close-period .nz44-metric>span{font-size:11px;color:#64748b;line-height:1.25}
                .nz40-close-period .nz44-metric>strong{font-size:12.5px;font-weight:750;color:#172b42;overflow-wrap:anywhere}
                .nz40-close-period .nz44-emphasis{background:#dff5e7}
                .nz40-close-period .nz44-session-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px 10px}
                .nz40-close-period .nz44-session-grid>div{min-width:0;display:flex;flex-direction:column;gap:1px}
                .nz40-close-period .nz44-session-grid span{font-size:10.5px;color:#64748b}
                .nz40-close-period .nz44-session-grid strong{font-size:11px;overflow-wrap:anywhere;color:#1e293b}
                .nz40-close-period .nz44-prior-group{border-top:1px dashed #bfd0ee;margin-top:8px;padding-top:7px}
                .nz40-close-period .nz44-prior-caption{font-size:11px;font-weight:700;color:#64748b;margin-bottom:5px}
                .nz40-close-period .nz44-note{font-size:11px;color:#9a3412;padding:4px}
                .nz40-close-period .nz40-mode{transition:background .12s,border-color .12s,box-shadow .12s;border:2px solid #cbd5e1!important;background:#fff!important;color:#475569!important}
                .nz40-close-period .nz40-mode.is-active{background:#1d4ed8!important;border-color:#1e40af!important;color:white!important;box-shadow:0 1px 6px rgba(37,99,235,.27)!important}
                .nz40-close-period .nz40-mode:focus-visible{outline:3px solid #93c5fd;outline-offset:2px}
                .nz40-close-period .nz40-direct-input{text-align:center;caret-color:#1d4ed8;background:#fff!important}
                @media(max-width:560px){.nz40-close-period .nz44-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.nz40-close-period .nz44-hero{font-size:20px}}

                /* NOZOM STAGE43 COMPACT SUMMARY CARDS */
                .nz40-close-period .nz40-summary{gap:7px!important}
                .nz40-close-period .nz40-summary>.nozom-close-section{
                    position:relative;min-width:0;border-radius:11px!important;
                    border:1px solid #dce4ed!important;background:#fff!important;
                    box-shadow:0 1px 3px rgba(15,23,42,.035)!important;
                    padding:8px 11px!important;
                }
                .nz40-close-period .nz40-summary>.nozom-close-section:nth-child(2){background:#f8fbff!important;border-color:#d9e8f7!important}
                .nz40-close-period .nz40-summary>.nozom-close-section:nth-child(3){background:#fbfcff!important}
                .nz40-close-period .nz40-summary>.nozom-close-payments-right{background:#f9fcfb!important;border-color:#dbece4!important}
                .nz40-close-period .nz40-summary>.nozom-prior-collections-preview{background:#fbf9ff!important;border:1px dashed #c7b9e8!important}
                .nz40-close-period .nz40-summary .nozom-close-section__title{display:none!important}
                .nz40-close-period .nz40-summary .nozom-close-session__grid{display:grid;gap:2px!important}
                .nz40-close-period .nz40-summary .nz-sum-row{
                    display:flex;align-items:center;justify-content:space-between;
                    gap:12px;margin:0!important;padding:2px 0!important;
                    font-size:12px!important;line-height:1.4!important;min-height:21px;
                }
                .nz40-close-period .nz40-summary .nz-sum-row span{min-width:0;flex:1 1 auto;color:#475569}
                .nz40-close-period .nz40-summary .nz-sum-row strong{min-width:0;flex:0 1 auto;font-size:12.5px!important;overflow-wrap:anywhere;text-align:start;color:#15243b}
                .nz40-close-period .nz40-summary .nozom-close-session .nz-sum-row strong{font-size:11.5px!important}
                .nz40-close-period .nz40-summary .nozom-close-legacy-note,
                .nz40-close-period .nz40-summary .nz43-warning{
                    font-size:11px!important;line-height:1.35!important;padding:4px 6px;
                    color:#9a3412;background:#fff7ed;border-radius:5px;margin:3px 0;
                }
                @media(max-width:850px){.nz40-close-period .nz40-summary>.nozom-close-section{padding:7px 9px!important}}

                /* NOZOM STAGE42 FIT VIEWPORT */
                .nz40-close-period{height:min(740px,calc(100dvh - 120px));max-height:calc(100dvh - 120px)!important;overflow:hidden!important;display:flex;flex-direction:column;box-sizing:border-box;min-height:0}
                .nz40-close-period .nz42-scroll{min-height:0;flex:1 1 auto;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:3px 5px 8px;scrollbar-gutter:stable}
                .nz40-close-period .nz40-grid{gap:9px!important;grid-template-columns:minmax(0,1fr) minmax(0,1.1fr)!important}
                .nz40-close-period .nz40-summary,.nz40-close-period .nz40-cash{gap:6px!important}
                .nz40-close-period .nz40-summary .nozom-close-section,.nz40-close-period .nz40-cash .nozom-close-section{padding:8px 10px!important}
                .nz40-close-period .nz40-mode-switch{margin:4px 0 6px!important;gap:6px!important}
                .nz40-close-period .nz40-mode{min-height:36px!important;padding:4px 6px!important}
                .nz40-close-period .nz40-cash .nozom-close-key{min-height:40px!important;padding:4px!important}
                .nz40-close-period .nz40-cash .nozom-close-keypad-card{padding:6px!important}
                .nz40-close-period .nz40-cash .nozom-close-total-box{min-height:60px!important;padding:7px!important}
                .nz40-close-period .nz40-cash .nozom-close-total-box__value{font-size:1.4rem!important}
                .nz40-close-period .nz40-direct-input{height:52px!important;font-size:1.6rem!important}
                .nz40-close-period .nozom-close-actions--bottom{flex:0 0 auto;position:relative;margin:0!important;padding:9px 6px 4px!important;border-top:1px solid #e5e7eb;background:white;z-index:2}
                .nz40-close-period .nozom-close-actions--bottom button{min-height:44px!important;min-width:135px!important}
                @media(max-width:850px){.nz40-close-period .nz40-grid{grid-template-columns:1fr!important}.nz40-close-period .nz40-cash{order:-1}}
                @media(max-height:720px){.nz40-close-period{height:calc(100dvh - 90px);max-height:calc(100dvh - 90px)!important}.nz40-close-period .nz40-cash .nozom-close-key{min-height:34px!important}}

				/* NOZOM STAGE45 SPACE EFFICIENT CLOSING LAYOUT */
                .nz40-close-period .nz40-summary{gap:5px!important}
                .nz40-close-period .nz40-summary>.nz44-card{padding:7px 9px!important;border-radius:10px!important}
                .nz40-close-period .nz44-session-grid{grid-template-columns:repeat(3,minmax(0,1fr))!important;gap:3px 8px!important}
                .nz40-close-period .nz44-session-grid>div{gap:0!important}
                .nz40-close-period .nz44-session-grid span{font-size:10px!important;line-height:1.2}
                .nz40-close-period .nz44-session-grid strong{font-size:10.5px!important;line-height:1.3}
                .nz40-close-period .nz44-sales{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:10px;align-items:center}
                .nz40-close-period .nz44-sales .nz44-card-heading{grid-column:1;font-size:12px;margin:0!important}
                .nz40-close-period .nz44-sales .nz44-hero{grid-column:2;grid-row:1;margin:0!important;font-size:20px!important;text-align:end}
                .nz40-close-period .nz44-sales .nz44-metrics{grid-column:1/-1}
                .nz40-close-period .nz44-metrics{grid-template-columns:repeat(3,minmax(0,1fr))!important;gap:4px!important}
                .nz40-close-period .nz44-metric{padding:4px 5px!important;gap:0!important;min-height:0!important}
                .nz40-close-period .nz44-metric>span{font-size:10px!important;line-height:1.15}
                .nz40-close-period .nz44-metric>strong{font-size:12px!important;line-height:1.2}
                .nz40-close-period .nz44-card-heading{margin-bottom:3px!important}
                .nz40-close-period .nz44-cash-summary .nz44-metrics{grid-template-columns:repeat(3,minmax(0,1fr))!important}
                .nz40-close-period .nz44-receipts{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:10px;align-items:center}
                .nz40-close-period .nz44-receipts>.nz44-card-heading{grid-column:1;margin:0!important}
                .nz40-close-period .nz44-receipts>.nz44-hero{grid-column:2;grid-row:1;margin:0!important;font-size:20px!important;text-align:end}
                .nz40-close-period .nz44-receipts>.nz44-metrics,.nz40-close-period .nz44-receipts>.nz44-prior-group,.nz40-close-period .nz44-receipts>.nz44-note{grid-column:1/-1}
                .nz40-close-period .nz44-prior-group{margin-top:3px!important;padding-top:4px!important}
                .nz40-close-period .nz40-cash{gap:5px!important}
                .nz40-close-period .nz40-cash .nozom-close-section{padding:6px 8px!important}
                .nz40-close-period .nz40-cash .nozom-close-keypad-card{padding:4px!important}
                .nz40-close-period .nz40-cash .nozom-close-key{min-height:36px!important;max-height:40px!important;padding:3px!important}
                .nz40-close-period .nz40-cash .nozom-close-total-box{min-height:52px!important;padding:5px 8px!important}
                .nz40-close-period .nz40-cash .nozom-close-total-box__value{font-size:1.35rem!important}
                .nz40-close-period .nz40-mode-switch{margin:3px 0 4px!important}
                .nz40-close-period .nz40-mode{min-height:34px!important}
                .nz40-close-period .nozom-close-actions--bottom{padding:6px 5px 3px!important}
                .nz40-close-period .nozom-close-actions--bottom button{min-height:42px!important}
                @media(max-width:1050px){
                  .nz40-close-period .nz44-session-grid{grid-template-columns:repeat(2,minmax(0,1fr))!important}
                  .nz40-close-period .nz44-metrics,.nz40-close-period .nz44-cash-summary .nz44-metrics{grid-template-columns:repeat(2,minmax(0,1fr))!important}
                }
                @media(max-width:520px){
                  .nz40-close-period .nz44-session-grid{grid-template-columns:1fr!important}
                  .nz40-close-period .nz44-sales .nz44-hero,.nz40-close-period .nz44-receipts>.nz44-hero{font-size:17px!important}
                }
                /* END NOZOM STAGE45 */
				/* NOZOM STAGE46 REFERENCE TILE DESIGN */
                .nz40-close-period .nz40-grid{grid-template-columns:minmax(0,1.65fr) minmax(315px,.85fr)!important;gap:10px!important}
                .nz40-close-period .nz40-summary{gap:7px!important;min-width:0}
                .nz40-close-period .nz46-sales-strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
                .nz40-close-period .nz46-mini-strip{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
                .nz40-close-period .nz46-payment-strip{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
                .nz40-close-period .nz46-tile,.nz40-close-period .nz46-wide{border-radius:11px;border:1px solid #cbdde5;background:#155e78;color:#fff;text-align:center;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;min-width:0;padding:8px 5px;box-sizing:border-box}
                .nz40-close-period .nz46-tile{min-height:66px}
                .nz40-close-period .nz46-tile>span,.nz40-close-period .nz46-wide>span{font-size:11px;line-height:1.25;font-weight:650;overflow-wrap:anywhere}
                .nz40-close-period .nz46-tile>strong,.nz40-close-period .nz46-wide>strong{font-size:18px;font-weight:800;line-height:1.2;font-variant-numeric:tabular-nums;max-width:100%;overflow-wrap:anywhere}
                .nz40-close-period .nz46-sales{background:#16764f;border-color:#16764f}
                .nz40-close-period .nz46-discount{background:#ad6b25;border-color:#ad6b25}
                .nz40-close-period .nz46-net{background:#147b6b;border-color:#147b6b}
                .nz40-close-period .nz46-tax{background:#52649b;border-color:#52649b}
                .nz40-close-period .nz46-wide{min-height:65px;background:#0f5775;border-color:#0f5775;padding:9px}
                .nz40-close-period .nz46-wide>strong{font-size:25px}
                .nz40-close-period .nz46-receipts{background:#245c98;border-color:#245c98}
                .nz40-close-period .nz46-returns{background:#8c5e76;border-color:#8c5e76}
                .nz40-close-period .nz46-invoices{background:#475569;border-color:#475569}
                .nz40-close-period .nz46-payment{background:#f0f7fc;border:1px solid #b9d4e5;color:#143d52}
                .nz40-close-period .nz46-prior,.nz40-close-period .nz46-cash-reconciliation,.nz40-close-period .nz46-session{padding:7px 9px;border:1px solid #dce5ed;border-radius:10px;background:#f8fafc}
                .nz40-close-period .nz46-prior{display:flex;justify-content:space-between;align-items:center;gap:10px;font-size:11px;background:#faf5ff;border-color:#e6d6fc}
                .nz40-close-period .nz46-cash-reconciliation,.nz40-close-period .nz46-session{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px}
                .nz40-close-period .nz46-stat{min-width:0;display:flex;flex-direction:column;gap:2px;padding:5px 6px;border-radius:7px;background:white;text-align:start}
                .nz40-close-period .nz46-stat span{font-size:10px;color:#64748b}
                .nz40-close-period .nz46-stat strong{font-size:11px;color:#172b42;overflow-wrap:anywhere}
                .nz40-close-period .nz46-actual{background:#e0f5ea}
                .nz40-close-period .nz46-warning{grid-column:1/-1;color:#92400e;font-size:11px;background:#fff7ed;padding:5px;border-radius:6px}
                .nz40-close-period .nz40-cash{gap:5px!important}
                .nz40-close-period .nz40-cash .nozom-close-count{padding:6px!important}
                .nz40-close-period .nz40-cash .nozom-denom-list{gap:3px!important}
                .nz40-close-period .nz40-cash .nozom-close-key{min-height:36px!important;max-height:39px!important}
                .nz40-close-period .nz40-cash .nozom-close-keypad-card{padding:4px!important}
                .nz40-close-period .nz40-cash .nozom-close-total-box{min-height:50px!important;padding:4px!important}
                .nz40-close-period .nz40-mode{min-height:35px!important;font-size:12px!important}
                @media(max-width:1120px){.nz40-close-period .nz40-grid{grid-template-columns:minmax(0,1.3fr) minmax(295px,.9fr)!important}.nz40-close-period .nz46-sales-strip{grid-template-columns:repeat(2,minmax(0,1fr))}}
                @media(max-width:800px){.nz40-close-period .nz40-grid{grid-template-columns:1fr!important}.nz40-close-period .nz46-sales-strip{grid-template-columns:repeat(4,minmax(0,1fr))}}
                @media(max-width:520px){.nz40-close-period .nz46-sales-strip,.nz40-close-period .nz46-payment-strip{grid-template-columns:repeat(2,minmax(0,1fr))}.nz40-close-period .nz46-cash-reconciliation,.nz40-close-period .nz46-session{grid-template-columns:repeat(2,minmax(0,1fr))}}
                /* END NOZOM STAGE46 */
                /* NOZOM STAGE47 APPROVED REFERENCE DASHBOARD */
                .nz40-close-period .nz40-grid{grid-template-columns:minmax(0,2.25fr) minmax(270px,.78fr)!important;gap:10px!important;align-items:start}
                .nz40-close-period .nz40-summary{display:block!important;min-width:0;direction:rtl}
                .nz40-close-period .nz47-board{display:flex;flex-direction:column;gap:8px;min-width:0;font-family:inherit}
                .nz40-close-period .nz47-top{display:grid;grid-template-columns:minmax(0,3.25fr) minmax(130px,1.1fr);gap:8px;direction:ltr}
                .nz40-close-period .nz47-sales-tiles{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;direction:rtl}
                .nz40-close-period .nz47-tile{min-width:0;min-height:74px;box-sizing:border-box;border-radius:12px;border:1px solid #bed7e9;background:#e9f3fc;color:#19364d;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;padding:8px 4px;text-align:center}
                .nz40-close-period .nz47-tile span,.nz40-close-period .nz47-feature span{font-size:11px;line-height:1.3;font-weight:750}
                .nz40-close-period .nz47-tile strong{font-size:17px;line-height:1.25;font-weight:800;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;max-width:100%}
                .nz40-close-period .nz47-feature{min-height:74px;box-sizing:border-box;border-radius:13px;background:linear-gradient(135deg,#10758a,#07475c);color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;text-align:center;padding:8px}
                .nz40-close-period .nz47-feature strong{font-size:22px;font-weight:850;line-height:1.15;font-variant-numeric:tabular-nums}
                .nz40-close-period .nz47-discount{background:#fff0e6;border-color:#f4d2bc}
                .nz40-close-period .nz47-net{background:#ddf7ed;border-color:#b6e6d0}
                .nz40-close-period .nz47-tax{background:#fff3dc;border-color:#f1ddba}
                .nz40-close-period .nz47-invoices{background:#e8edfd;border-color:#c6d4f2}
                .nz40-close-period .nz47-payment-section{display:grid;grid-template-columns:minmax(86px,.65fr) minmax(0,3fr) minmax(125px,1.1fr);gap:8px;direction:ltr}
                .nz40-close-period .nz47-method-block{display:flex;flex-direction:column;gap:6px;min-width:0}
                .nz40-close-period .nz47-methods{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;min-height:73px;direction:rtl}
                .nz40-close-period .nz47-payment{min-height:67px;background:#edf7ff;border-color:#bcd9ee}
                .nz40-close-period .nz47-returns,.nz40-close-period .nz47-features{display:flex;flex-direction:column;gap:6px}
                .nz40-close-period .nz47-returns>.nz47-tile{flex:1;background:linear-gradient(145deg,#0c7882,#075064);color:#fff;border-color:#146a77;min-height:145px}
                .nz40-close-period .nz47-features>.nz47-feature{flex:1;min-height:70px}
                .nz40-close-period .nz47-prior{background:linear-gradient(135deg,#177d85,#0c4f67)}
                .nz40-close-period .nz47-placeholder{border:1px dashed #d5c7ee;border-radius:10px;background:#f9f6ff;color:#694f83;font-size:11px;display:flex;align-items:center;justify-content:center;text-align:center;padding:8px;grid-column:1/-1}
                .nz40-close-period .nz47-warning{padding:6px 9px;background:#fff7e9;border:1px solid #f4d2a3;border-radius:9px;color:#92400e;font-size:11px}
                .nz40-close-period .nz47-reconciliation{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;direction:rtl}
                .nz40-close-period .nz47-reconciliation .nz47-tile{min-height:69px;background:#ecf7fc}
                .nz40-close-period .nz47-reconciliation .nz47-opening{background:#def6e9}
                .nz40-close-period .nz47-reconciliation .nz47-expected{background:linear-gradient(135deg,#0c7384,#09475e);color:white}
                .nz40-close-period .nz47-reconciliation .nz47-actual{background:#e0f3e9}
                .nz40-close-period .nz47-reconciliation .nz47-difference{background:#fff5e9}
                .nz40-close-period .nz47-info-strip{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;direction:rtl}
                .nz40-close-period .nz47-info{background:#f3f7fb;border:1px solid #dde8f1;border-radius:11px;min-height:57px;padding:7px 5px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;text-align:center;min-width:0}
                .nz40-close-period .nz47-info span{font-size:10px;color:#64748b;font-weight:700}
                .nz40-close-period .nz47-info strong{font-size:11px;color:#17334d;line-height:1.25;overflow-wrap:anywhere;max-width:100%}
                .nz40-close-period .nz40-cash{min-width:0;gap:6px!important}
                .nz40-close-period .nz40-cash .nozom-close-count{padding:6px!important}
                .nz40-close-period .nz40-cash .nozom-close-key{min-height:36px!important;max-height:40px!important}
                .nz40-close-period .nz40-cash .nozom-close-total-box{min-height:58px!important}
                .nz40-close-period .nz40-cash .nz40-mode{font-size:11px!important;padding:4px!important}
                .nz40-close-period .nz40-cash .nozom-denom-row{font-size:11px!important}
                @media(max-width:1240px){.nz40-close-period .nz40-grid{grid-template-columns:minmax(0,1.8fr) minmax(275px,.85fr)!important}.nz40-close-period .nz47-sales-tiles{grid-template-columns:repeat(3,minmax(0,1fr))}.nz40-close-period .nz47-top{grid-template-columns:minmax(0,2.4fr) minmax(130px,1fr)}.nz40-close-period .nz47-methods{grid-template-columns:repeat(2,minmax(0,1fr))}.nz40-close-period .nz47-info-strip{grid-template-columns:repeat(3,minmax(0,1fr))}}
                @media(max-width:850px){.nz40-close-period .nz40-grid{grid-template-columns:1fr!important}.nz40-close-period .nz40-cash{order:0!important}.nz40-close-period .nz47-payment-section{grid-template-columns:minmax(70px,.55fr) minmax(0,2.8fr) minmax(130px,1fr)}}
                @media(max-width:560px){.nz40-close-period .nz47-top,.nz40-close-period .nz47-payment-section{grid-template-columns:1fr}.nz40-close-period .nz47-sales-tiles{grid-template-columns:repeat(2,minmax(0,1fr))}.nz40-close-period .nz47-returns>.nz47-tile{min-height:66px}.nz40-close-period .nz47-reconciliation,.nz40-close-period .nz47-info-strip{grid-template-columns:repeat(2,minmax(0,1fr))}}
                /* END NOZOM STAGE47 */
                /* NOZOM STAGE48 VISUAL POLISH AND ACTIONS */
                .nz40-close-period .nz40-grid{grid-template-columns:minmax(0,2.28fr) minmax(278px,.82fr)!important;gap:12px!important}
                .nz40-close-period .nz40-summary{display:flex!important;flex-direction:column;gap:12px!important;min-height:100%;align-self:stretch}
                .nz40-close-period .nz47-board{gap:9px!important}
                .nz40-close-period .nz47-top,.nz40-close-period .nz47-payment-section,.nz40-close-period .nz47-reconciliation,.nz40-close-period .nz47-info-strip{gap:8px!important}
                .nz40-close-period .nz47-tile,.nz40-close-period .nz47-feature,.nz40-close-period .nz47-info{border-radius:12px!important;box-shadow:0 2px 8px rgba(15,45,62,.05)}
                .nz40-close-period .nz47-tile{padding:10px 6px!important;gap:5px!important;min-height:73px!important;border-color:#d2e1ec}
                .nz40-close-period .nz47-tile span,.nz40-close-period .nz47-feature span{font-size:11px!important;font-weight:700!important;line-height:1.3;text-align:center}
                .nz40-close-period .nz47-tile strong{font-size:17px!important;line-height:1.2!important;white-space:normal}
                .nz40-close-period .nz47-feature{background:linear-gradient(145deg,#087689,#064d62)!important;border:1px solid #075c72!important;padding:9px 6px!important;gap:5px!important}
                .nz40-close-period .nz47-feature strong{font-size:21px!important}
                .nz40-close-period .nz47-sales{background:#e8f3ff!important;border-color:#c8def1!important}
                .nz40-close-period .nz47-discount{background:#fff1e8!important;border-color:#f4d8c6!important}
                .nz40-close-period .nz47-net{background:#e4f7ef!important;border-color:#bde4d0!important}
                .nz40-close-period .nz47-tax{background:#fff5de!important;border-color:#efdfbd!important}
                .nz40-close-period .nz47-invoices{background:#edf0ff!important;border-color:#d6dafa!important}
                .nz40-close-period .nz47-payment{background:#edf6fb!important;border-color:#cce4ef!important}
                .nz40-close-period .nz47-returns>.nz47-tile{min-height:145px!important;background:linear-gradient(145deg,#9d6286,#784968)!important;border-color:#a77b99!important}
                .nz40-close-period .nz47-prior{background:linear-gradient(145deg,#6d6aaf,#4f518e)!important;border-color:#5f60a2!important}
                .nz40-close-period .nz47-reconciliation .nz47-expected{background:linear-gradient(145deg,#09788b,#08546a)!important;color:white!important}
                .nz40-close-period .nz47-reconciliation .nz47-opening{background:#e5f7ed!important}
                .nz40-close-period .nz47-reconciliation .nz47-actual{background:#dcf5e7!important}
                .nz40-close-period .nz47-reconciliation .nz47-difference{background:#fff2e9!important}
                .nz40-close-period .nz47-info{background:#f5f8fc!important;border-color:#dfe8ef!important}
                .nz40-close-period .nz47-info strong{overflow-wrap:anywhere;word-break:break-word}
                .nz40-close-period .nz48-actions{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;margin-top:16px;padding:0 2px;direction:rtl;align-self:stretch}
                .nz40-close-period .nz48-actions .btn{display:flex;justify-content:center;align-items:center;min-height:48px!important;border:0!important;border-radius:11px!important;font-size:13px!important;font-weight:800!important;padding:7px 9px!important;white-space:normal;line-height:1.4}
                .nz40-close-period .nz48-actions .nz48-close{background:#c92730!important;color:#fff!important}
                .nz40-close-period .nz48-actions .nz48-close:disabled{opacity:.45!important;cursor:not-allowed}
                .nz40-close-period .nz48-actions .nz48-cancel{background:#677383!important;color:white!important}
                .nz40-close-period .nz48-actions .nz48-open-drawer{background:#e0f4ed!important;border:1px solid #a4d8c4!important;color:#17684f!important}
                .nz40-close-period .nz48-actions .btn:focus-visible{outline:3px solid #60a5fa!important;outline-offset:2px}
                .nz40-close-period .nz40-cash .nz40-mode{border-radius:10px!important}
                .nz40-close-period .nz40-cash .nz40-mode.is-active{background:#1d4ed8!important;color:#fff!important;border-color:#1d4ed8!important}
                .nz40-close-period .nz40-cash .nozom-close-total-box{background:#e8f4fc!important;border:2px solid #5ca5d3!important;border-radius:12px!important}
                @media(max-width:1240px){.nz40-close-period .nz40-grid{grid-template-columns:minmax(0,1.9fr) minmax(268px,.85fr)!important}}
                @media(max-width:950px){.nz40-close-period .nz48-actions{grid-template-columns:repeat(3,minmax(0,1fr))}.nz40-close-period .nz48-actions .btn{font-size:12px!important}}
                @media(max-width:850px){.nz40-close-period .nz40-grid{grid-template-columns:1fr!important}.nz40-close-period .nz48-actions{margin-top:10px}}
                @media(max-width:500px){.nz40-close-period .nz48-actions{grid-template-columns:1fr!important}}
                /* END NOZOM STAGE48 */

/* NOZOM STAGE49 ALIGNED CASH AND ICON ACTIONS */
.nz40-close-period{height:auto!important;min-height:0!important;max-height:calc(100dvh - 76px)!important;overflow:hidden!important}
.nz40-close-period .nz42-scroll{flex:0 1 auto!important;min-height:0!important;overflow-y:auto!important;padding-bottom:10px!important}
.nz40-close-period .nz40-grid{align-items:stretch!important}
.nz40-close-period .nz40-summary{display:flex!important;flex-direction:column!important;min-height:0!important;align-self:stretch!important}
.nz40-close-period .nz40-cash{display:flex!important;flex-direction:column!important;min-height:0!important;align-self:stretch!important}
.nz40-close-period .nz48-actions{margin-top:auto!important;padding-top:12px!important;gap:10px!important;align-self:stretch!important}
.nz40-close-period .nz40-cash>.nozom-close-total-box{margin-top:auto!important;min-height:78px!important;padding:8px!important;flex:0 0 auto!important}
.nz40-close-period .nz48-actions .btn{min-height:78px!important;padding:9px 6px!important;display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:center!important;gap:5px!important;line-height:1.2!important}
.nz40-close-period .nz49-action-icon{width:22px;height:22px;flex:none;display:block}
.nz40-close-period .nz48-actions .btn:disabled .nz49-action-icon{opacity:.8}
@media(max-width:850px){
 .nz40-close-period .nz40-grid{align-items:stretch!important}
 .nz40-close-period .nz48-actions{margin-top:10px!important}
 .nz40-close-period .nz40-cash>.nozom-close-total-box{margin-top:8px!important}
}
@media(max-height:660px){.nz40-close-period .nz48-actions .btn{min-height:66px!important}.nz40-close-period .nz40-cash>.nozom-close-total-box{min-height:66px!important}}
/* END NOZOM STAGE49 */

/* NOZOM STAGE50 COMPACT MODAL PAYMENT LAYOUT */
/* Stop earlier fixed-height dialog styles from reserving blank space. */
.nozom-close-period-dialog .modal-dialog,
.nozom-close-period-dialog .modal-content,
.nozom-close-period-dialog .modal-body,
.nozom-close-period-dialog .form-layout,
.nozom-close-period-dialog .form-page,
.nozom-close-period-dialog .form-section,
.nozom-close-period-dialog .section-body{
    min-height:0!important;
}
.nozom-close-period-dialog .modal-content{height:auto!important;max-height:calc(100dvh - 36px)!important;overflow:hidden!important}
.nozom-close-period-dialog .modal-body{height:auto!important;max-height:calc(100dvh - 100px)!important;overflow:auto!important}
.nz40-close-period{height:auto!important;min-height:0!important;max-height:calc(100dvh - 110px)!important;display:flex!important;flex-direction:column!important;overflow:hidden!important}
.nz40-close-period .nz42-scroll{height:auto!important;flex:0 1 auto!important;min-height:0!important;overflow-y:auto!important;overflow-x:hidden!important;padding-bottom:5px!important}
.nz40-close-period .nz40-grid{align-items:start!important}
.nz40-close-period .nz40-summary,.nz40-close-period .nz40-cash{min-height:0!important;align-self:stretch!important}
.nz40-close-period .nz40-summary{gap:8px!important}
/* Payment tiles occupy the entire available middle track instead of leaving two empty grid columns. */
.nz40-close-period .nz47-methods{grid-template-columns:repeat(auto-fit,minmax(min(100%,115px),1fr))!important;align-content:stretch!important;min-height:0!important}
.nz40-close-period .nz47-method-block{min-width:0;gap:8px!important}
.nz40-close-period .nz47-payment-section{align-items:stretch!important}
.nz40-close-period .nz47-returns>.nz47-tile{height:100%;min-height:0!important}
.nz40-close-period .nz47-features>.nz47-feature{min-height:64px!important}
.nz40-close-period .nz48-actions{margin-top:10px!important;padding-top:0!important;flex:0 0 auto!important}
.nz40-close-period .nz40-cash>.nozom-close-total-box{margin-top:10px!important;min-height:78px!important}
@media(min-width:851px){.nz40-close-period .nz40-grid{align-items:stretch!important}}
@media(max-width:850px){.nz40-close-period .nz47-methods{grid-template-columns:repeat(2,minmax(0,1fr))!important}.nz40-close-period .nz40-cash>.nozom-close-total-box{margin-top:8px!important}}
/* END NOZOM STAGE50 */




                @media(max-width:850px){.nz40-close-period .nz40-grid{grid-template-columns:1fr}.nz40-close-period .nz40-cash{order:-1}}
/* NOZOM STAGE76 — Clean closing dashboard, presentation only */
.nz40-close-period .nz47-board{--nz-ink:#16334b;--nz-muted:#62758b;--nz-line:#dbe6ee;--nz-brand:#075d72;gap:11px!important;color:var(--nz-ink)}
.nz40-close-period .nz47-top,.nz40-close-period .nz47-payment-section,.nz40-close-period .nz47-reconciliation,.nz40-close-period .nz47-info-strip{gap:7px!important}
.nz40-close-period .nz47-top{grid-template-columns:minmax(0,3.5fr) minmax(154px,1fr)!important;align-items:stretch}
.nz40-close-period .nz47-sales-tiles{grid-template-columns:repeat(5,minmax(0,1fr))!important;gap:7px!important}
.nz40-close-period .nz47-tile,.nz40-close-period .nz47-info{box-shadow:none!important;border:1px solid var(--nz-line)!important;border-radius:12px!important;background:#fff!important;color:var(--nz-ink)!important}
.nz40-close-period .nz47-tile{min-height:76px!important;padding:11px 5px!important;gap:7px!important}
.nz40-close-period .nz47-tile span,.nz40-close-period .nz47-feature span{color:var(--nz-muted)!important;font-size:11px!important;font-weight:650!important;line-height:1.35!important}
.nz40-close-period .nz47-tile strong{color:var(--nz-ink)!important;font-size:18px!important;font-weight:800!important;line-height:1.15!important;font-variant-numeric:tabular-nums;overflow-wrap:normal!important;word-break:normal!important;white-space:nowrap!important;direction:ltr;unicode-bidi:isolate}
.nz40-close-period .nz47-feature{box-shadow:none!important;border:1px solid #095d74!important;border-radius:13px!important;background:linear-gradient(135deg,#06788a,#075069)!important;min-height:76px!important;padding:11px 8px!important;gap:7px!important}
.nz40-close-period .nz47-feature span{color:#dcf4f9!important}
.nz40-close-period .nz47-feature strong{color:white!important;font-size:24px!important;font-weight:850!important;white-space:nowrap;direction:ltr;unicode-bidi:isolate}
.nz40-close-period .nz47-sales-tiles .nz47-net{background:#edf9f3!important;border-color:#c8e8d7!important}
.nz40-close-period .nz47-payment-section{grid-template-columns:minmax(96px,.56fr) minmax(0,2.6fr) minmax(155px,1.05fr)!important;align-items:stretch}
.nz40-close-period .nz47-returns>.nz47-tile{height:100%;min-height:0!important;background:#fff8f8!important;border-color:#f0d5dc!important}
.nz40-close-period .nz47-returns>.nz47-tile strong{color:#9d4b62!important}
.nz40-close-period .nz47-method-block{gap:7px!important}
.nz40-close-period .nz47-methods{grid-template-columns:repeat(auto-fit,minmax(min(100%,130px),1fr))!important;gap:7px!important;min-height:70px!important}
.nz40-close-period .nz47-payment{background:#f3f8fc!important;border-color:#d7e6ef!important;min-height:70px!important}
.nz40-close-period .nz47-prior-methods .nz47-payment{background:#f7f5ff!important;border-color:#e1dcfa!important}
.nz40-close-period .nz47-features{gap:7px!important}
.nz40-close-period .nz47-features>.nz47-feature{min-height:72px!important}
.nz40-close-period .nz47-features>.nz47-prior{background:#f0edff!important;border-color:#d9d1fb!important}
.nz40-close-period .nz47-features>.nz47-prior span{color:#615594!important}
.nz40-close-period .nz47-features>.nz47-prior strong{color:#443c80!important;font-size:23px!important}
.nz40-close-period .nz47-reconciliation{grid-template-columns:repeat(5,minmax(0,1fr))!important;gap:7px!important}
.nz40-close-period .nz47-reconciliation .nz47-tile{min-height:80px!important}
.nz40-close-period .nz47-reconciliation .nz47-expected{background:#e7f4f8!important;border-color:#b9dce6!important}
.nz40-close-period .nz47-reconciliation .nz47-expected strong{color:#075d72!important}
.nz40-close-period .nz47-reconciliation .nz47-actual{background:#edf9f3!important;border-color:#c2e8d4!important}
.nz40-close-period .nz47-reconciliation .nz47-difference{background:#fff8ed!important;border-color:#f4e2c6!important}
.nz40-close-period .nz47-info-strip{grid-template-columns:repeat(5,minmax(0,1fr))!important;border:1px solid var(--nz-line);border-radius:12px;padding:7px;background:#f6f9fc;gap:5px!important}
.nz40-close-period .nz47-info{min-height:58px!important;padding:7px 4px!important;border:0!important;background:transparent!important;border-radius:7px!important;gap:5px!important}
.nz40-close-period .nz47-info span{font-size:10px!important;color:var(--nz-muted)!important}
.nz40-close-period .nz47-info strong{font-size:11px!important;color:var(--nz-ink)!important;line-height:1.3!important;overflow-wrap:anywhere}
@media(max-width:1250px){.nz40-close-period .nz47-sales-tiles{grid-template-columns:repeat(3,minmax(0,1fr))!important}.nz40-close-period .nz47-top{grid-template-columns:minmax(0,2.1fr) minmax(145px,1fr)!important}.nz40-close-period .nz47-payment-section{grid-template-columns:minmax(78px,.55fr) minmax(0,2.6fr) minmax(142px,1fr)!important}.nz40-close-period .nz47-info-strip{grid-template-columns:repeat(3,minmax(0,1fr))!important}}
@media(max-width:900px){.nz40-close-period .nz47-reconciliation{grid-template-columns:repeat(3,minmax(0,1fr))!important}}
@media(max-width:560px){.nz40-close-period .nz47-top,.nz40-close-period .nz47-payment-section{grid-template-columns:1fr!important}.nz40-close-period .nz47-sales-tiles,.nz40-close-period .nz47-reconciliation,.nz40-close-period .nz47-info-strip{grid-template-columns:repeat(2,minmax(0,1fr))!important}.nz40-close-period .nz47-feature{min-height:70px!important}.nz40-close-period .nz47-methods{grid-template-columns:repeat(2,minmax(0,1fr))!important}}
/* END NOZOM STAGE76 */


/* NOZOM STAGE77 — Closing dashboard readability and alignment */
.nz40-close-period .nz40-grid{align-items:stretch!important}
.nz40-close-period .nz40-summary,.nz40-close-period .nz40-cash{display:flex!important;flex-direction:column!important;justify-content:space-between!important;min-height:0!important}
.nz40-close-period .nz47-tile strong,.nz40-close-period .nz47-payment strong{font-size:16px!important;font-weight:800!important;line-height:1.2!important}
.nz40-close-period .nz47-feature strong{font-size:19px!important;font-weight:800!important;line-height:1.18!important}
.nz40-close-period .nz47-features>.nz47-prior strong{font-size:19px!important}
.nz40-close-period .nz47-info strong{font-size:11px!important}
.nz40-close-period .nz47-feature,.nz40-close-period .nz47-primary{background:linear-gradient(145deg,#0f7483,#0b6070)!important;border-color:#0c6b79!important}
.nz40-close-period .nz47-feature span{color:#e7f6fa!important}
.nz40-close-period .nz47-reconciliation .nz47-expected{background:linear-gradient(145deg,#0f7382,#0b5d6d)!important;border-color:#0d6977!important;color:#fff!important}
.nz40-close-period .nz48-actions{margin-top:12px!important;gap:10px!important;align-self:stretch!important}
.nz40-close-period .nz48-actions .btn{min-height:84px!important;padding:10px 8px!important;border-radius:12px!important}
.nz40-close-period .nz40-cash>.nozom-close-total-box{margin-top:12px!important;min-height:84px!important;padding:10px 8px!important;border-radius:12px!important;display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:center!important}
.nz40-close-period .nz40-cash .nozom-close-total-box__value{font-size:1.5rem!important;line-height:1.15!important}
@media(max-height:660px){.nz40-close-period .nz48-actions .btn,.nz40-close-period .nz40-cash>.nozom-close-total-box{min-height:72px!important}}
/* END NOZOM STAGE77 */


/* NOZOM STAGE78 — Symmetric closing overview and cash count */
.nz40-close-period .nz78-section-title,
.nz40-close-period .nz40-count>.nozom-close-section__title{
 display:flex!important;align-items:center;justify-content:center;
 min-height:51px!important;margin:0 0 11px!important;padding:8px 12px!important;
 border:1px solid #b9d3f2!important;border-radius:13px!important;
 background:#e5f1ff!important;color:#153b5a!important;
 font-size:18px!important;font-weight:800!important;line-height:1.35!important;
 box-shadow:none!important;text-align:center!important;
}
.nz40-close-period .nz78-section-title{margin-bottom:11px!important}
/* Identical six-column tracks across both bands: invoices=returns; sales total=period receipts. */
.nz40-close-period .nz47-top,
.nz40-close-period .nz47-payment-section{
 display:grid!important;
 grid-template-columns:repeat(6,minmax(0,1fr))!important;
 gap:8px!important;direction:ltr!important;align-items:stretch!important;
}
.nz40-close-period .nz47-sales-tiles{display:contents!important}
.nz40-close-period .nz47-sales-tiles>.nz47-invoices{grid-column:1!important;grid-row:1!important}
.nz40-close-period .nz47-sales-tiles>.nz47-tax{grid-column:2!important;grid-row:1!important}
.nz40-close-period .nz47-sales-tiles>.nz47-net{grid-column:3!important;grid-row:1!important}
.nz40-close-period .nz47-sales-tiles>.nz47-discount{grid-column:4!important;grid-row:1!important}
.nz40-close-period .nz47-sales-tiles>.nz47-sales{grid-column:5!important;grid-row:1!important}
.nz40-close-period .nz47-top>.nz47-feature{grid-column:6!important;grid-row:1!important}
.nz40-close-period .nz47-payment-section>.nz47-returns{grid-column:1!important;min-width:0!important}
.nz40-close-period .nz47-payment-section>.nz47-method-block{grid-column:2 / span 4!important;min-width:0!important}
.nz40-close-period .nz47-payment-section>.nz47-features{grid-column:6!important;min-width:0!important}
.nz40-close-period .nz47-features>.nz47-feature{min-width:0!important}
/* Pastel total cards, with clear ink instead of white text on saturated teal. */
.nz40-close-period .nz47-top>.nz47-primary{
 background:#e2f5ea!important;border-color:#bce4d0!important;color:#173b39!important;
}
.nz40-close-period .nz47-top>.nz47-primary span,
.nz40-close-period .nz47-top>.nz47-primary strong{color:#173b39!important}
.nz40-close-period .nz47-features>.nz47-primary{
 background:#fff2dc!important;border-color:#f0dcb7!important;color:#64492a!important;
}
.nz40-close-period .nz47-features>.nz47-primary span,
.nz40-close-period .nz47-features>.nz47-primary strong{color:#64492a!important}
.nz40-close-period .nz47-reconciliation .nz47-expected{
 background:#e5f1ff!important;border-color:#bfd9f2!important;color:#173b59!important;
}
.nz40-close-period .nz47-reconciliation .nz47-expected span,
.nz40-close-period .nz47-reconciliation .nz47-expected strong{color:#173b59!important}
/* Reduce the number type slightly and let large values shrink without breaking layout. */
.nz40-close-period .nz47-tile strong,.nz40-close-period .nz47-payment strong{
 font-size:clamp(12px,1vw,15px)!important;letter-spacing:-.22px!important;
 line-height:1.2!important;white-space:nowrap!important;
}
.nz40-close-period .nz47-feature strong{
 font-size:clamp(13px,1.05vw,16px)!important;letter-spacing:-.25px!important;
 white-space:nowrap!important;
}
.nz40-close-period .nz47-tile,.nz40-close-period .nz47-feature{padding-inline:3px!important}
.nz40-close-period .nz40-cash .nz40-mode-switch{
 display:grid!important;grid-template-columns:1fr 1fr!important;gap:8px!important;
 margin:8px 0 5px!important;
}
.nz40-close-period .nz40-cash .nz40-mode{border:1px solid #a9c4e3!important;color:#194568!important;background:#eff6ff!important;font-weight:750!important}
.nz40-close-period .nz40-cash .nz40-mode.is-active{background:#2457d7!important;border-color:#2457d7!important;color:#fff!important}
.nz40-close-period .nz40-cash .nozom-close-keypad-card{margin-top:0!important}
@media(max-width:930px){
 .nz40-close-period .nz47-top{grid-template-columns:repeat(3,minmax(0,1fr))!important}
 .nz40-close-period .nz47-top>.nz47-feature{grid-column:1 / -1!important;grid-row:1!important}
 .nz40-close-period .nz47-sales-tiles>.nz47-sales{grid-column:3!important;grid-row:2!important}
 .nz40-close-period .nz47-sales-tiles>.nz47-discount{grid-column:2!important;grid-row:2!important}
 .nz40-close-period .nz47-sales-tiles>.nz47-net{grid-column:1!important;grid-row:2!important}
 .nz40-close-period .nz47-sales-tiles>.nz47-tax{grid-column:3!important;grid-row:3!important}
 .nz40-close-period .nz47-sales-tiles>.nz47-invoices{grid-column:2!important;grid-row:3!important}
 .nz40-close-period .nz47-payment-section{grid-template-columns:repeat(3,minmax(0,1fr))!important}
 .nz40-close-period .nz47-payment-section>.nz47-returns{grid-column:1!important}
 .nz40-close-period .nz47-payment-section>.nz47-method-block{grid-column:2 / span 2!important}
 .nz40-close-period .nz47-payment-section>.nz47-features{grid-column:1 / -1!important;display:grid!important;grid-template-columns:1fr 1fr!important}
}
/* END NOZOM STAGE78 */


/* NOZOM STAGE79 — Smaller dashboard amounts and renamed receipts */
/* Reduce the displayed numeric values without shrinking any card headings. */
.nz40-close-period .nz47-board .nz47-tile > strong,
.nz40-close-period .nz47-board .nz47-payment > strong{
  font-size:13px!important;
  line-height:1.25!important;
  font-weight:800!important;
  font-variant-numeric:tabular-nums!important;
}
.nz40-close-period .nz47-board .nz47-feature > strong,
.nz40-close-period .nz47-board .nz47-features > .nz47-prior > strong{
  font-size:14px!important;
  line-height:1.25!important;
  font-weight:800!important;
  font-variant-numeric:tabular-nums!important;
}
.nz40-close-period .nz40-cash .nozom-close-total-box__value{
  font-size:1.25rem!important;
  line-height:1.2!important;
}
/* END NOZOM STAGE79 */


				</style>
				<div class="nz42-scroll">
				${warnings_html(meta)}
				<div class="nz40-grid">
					<div class="nz40-summary" dir="${dir}"><div class="nz78-section-title">${esc(prior_collections_text('Period Closing Summary','ملخص إقفال الفترة'))}</div>${stage47_dashboard_html(preview)}
<div class="nz48-actions" role="group" aria-label="${esc(prior_collections_text('Period actions', 'إجراءات الفترة'))}">
                        <button type="button" class="btn nozom-close-btn-close nz48-close" ${can_close ? "" : "disabled"}><svg class="nz49-action-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg><span>${esc(__("Close Period"))}</span></button>
                        <button type="button" class="btn nozom-close-btn-cancel nz48-cancel"><svg class="nz49-action-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg><span>${esc(__("Cancel"))}</span></button>
                        <button type="button" class="btn nz48-open-drawer" aria-label="${esc(prior_collections_text('Open cash drawer', 'فتح درج الكاشير'))}"><svg class="nz49-action-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M10 15h4"/></svg><span>${esc(prior_collections_text('Open cash drawer', 'فتح درج الكاشير'))}</span></button>
                    </div></div>
					<div class="nz40-cash" dir="${dir}">
						${cash_count_panel(preview)}
				<div class="nz40-mode-switch" role="group" aria-label="${esc(prior_collections_text("Cash counting method", "طريقة جرد النقدية"))}">
					<button type="button" class="nz40-mode nz40-mode-denoms is-active" aria-pressed="true">${esc(prior_collections_text("Denominations", "فئات العملات"))}</button>
					<button type="button" class="nz40-mode nz40-mode-total" aria-pressed="false">${esc(prior_collections_text("Enter Total", "إدخال الإجمالي"))}</button>
				</div>
						<div class="nozom-close-section nozom-close-keypad-card">${keypad_html()}<button type="button" class="nz40-decimal" hidden aria-label="Decimal point">.</button></div>
						<div class="nozom-close-total-box">
							<div class="nozom-close-total-box__label">${esc(prior_collections_text("Total Actual Cash", "إجمالي النقدية الفعلية"))}</div>
							<strong class="nozom-close-total-box__value nozom-close-actual" dir="ltr">${money(actual_cash(),preview.currency)}</strong>
						</div>
					</div>
				</div>
				</div><!-- nz42-scroll -->

			</div>`;
	}

	function warnings_html({ pending_sales, local_drafts, online }) {
		let html = "";
		if (!online) {
			html += `<div class="nozom-close-warn is-danger">${esc(
				__("Closing the POS requires an online connection.")
			)}</div>`;
		}
		if (pending_sales > 0) {
			html += `<div class="nozom-close-warn is-danger">${esc(
				__("POS cannot be closed while offline sales are waiting to sync.")
			)}
			<div class="nozom-close-warn__meta">${esc(__("Pending Offline Sales"))}: <strong>${pending_sales}</strong></div>
			</div>`;
		}
		if (local_drafts > 0) {
			html += `<div class="nozom-close-warn is-info">${esc(__("Local Drafts"))}: <strong>${local_drafts}</strong></div>`;
		}
		return html;
	}

	function refresh_counts($root) {
		const currency = state.preview.currency;
		const cash = state.preview.cash || {};
		const actual = actual_cash();
		const diff = actual - flt(expected_cash_for_display(state.preview));
		$root.find(".nozom-denom-list").html(denom_rows_html());
		$root.find(".nozom-close-actual").text(money(actual, currency));
		$root
			.find(".nozom-close-diff")
			.text(money(diff, currency))
			.toggleClass("is-neg", diff < -0.0001)
			.toggleClass("is-pos", diff > 0.0001);
		bind_denom_clicks($root);
		const $input = $root.find(".nz40-direct-input");
		if (state.count_mode === "total" && !$input.is(":focus")) $input.val(state.direct_total);
		$root.find(".nz40-error").prop("hidden", state.count_mode !== "total" || valid_direct_total());
		$root.find(".nozom-close-btn-close").prop("disabled", state.count_mode === "total" && !valid_direct_total() || !is_online() || close_request_active || state.pending_sales > 0);
	}

	function apply_key(key) {
		if (state.count_mode === "total") {
			const input = String(state.direct_total || "");
			if (key === "C" || key === "c") state.direct_total = "";
			else if (key === "Backspace" || key === "backspace" || key === "⌫") state.direct_total = input.slice(0, -1);
			else if (key === "." && !input.includes(".")) state.direct_total = input ? input + "." : "0.";
			else if (/^[0-9]$/.test(String(key))) {
				const next = input === "0" ? String(key) : input + String(key);
				if (/^\d{1,9}(?:\.\d{0,2})?$/.test(next)) state.direct_total = next;
			}
			return;
		}
		const denom = cd().normalize_denom(state.selected_denom);
		if (denom == null) return;
		cd().set_qty(state.denoms, denom, cd().apply_qty_key(cd().qty_of(state.denoms, denom), key));
	}

	function bind_denom_clicks($root) {
		$root.find(".nozom-denom-row").off("click.nozom_close").on("click.nozom_close", function () {
			state.selected_denom = cd().normalize_denom($(this).attr("data-denom"));
			refresh_counts($root);
		});
	}

	function bind_main($root, meta) {
		bind_denom_clicks($root);
		function select_mode(mode) {
			state.count_mode = mode;
			$root.find(".nz40-denom-panel").prop("hidden", mode !== "denoms");
			$root.find(".nz40-decimal").prop("hidden", mode !== "total");
			$root.find(".nz40-direct-panel").prop("hidden", mode !== "total");
			$root.find(".nz40-mode-denoms").toggleClass("is-active", mode === "denoms").attr("aria-pressed", String(mode === "denoms"));
			$root.find(".nz40-mode-total").toggleClass("is-active", mode === "total").attr("aria-pressed", String(mode === "total"));
			if (mode === "total") {
                state.direct_total = "";
                const $direct = $root.find(".nz40-direct-input");
                $direct.val("");
                // Dialog contents are already visible here; focus without a timer.
                $direct.trigger("focus");
            }
			refresh_counts($root);
		}
		$root.find(".nz40-mode-denoms").on("click", () => select_mode("denoms"));
		$root.find(".nz40-mode-total").on("click", () => select_mode("total"));
		$root.find(".nz40-decimal").on("click", () => {apply_key(".");$root.find(".nz40-direct-input").val(state.direct_total).trigger("focus");refresh_counts($root);});
		$root.find(".nz40-direct-input").on("input", function() {
			state.direct_total = String($(this).val()).trim();
			refresh_counts($root);
		});
		$root.find(".nozom-close-key").on("click", function () {
            apply_key($(this).attr("data-key"));
            if (state.count_mode === "total") $root.find(".nz40-direct-input").val(state.direct_total).trigger("focus");
            refresh_counts($root);
        });
		$(document)
			.off("keydown.nozom_close_period")
			.on("keydown.nozom_close_period", (e) => {
				if (!dialog?.display || state?.closed) return;
				if (e.target && $(e.target).is("input,textarea,[contenteditable]")) return;
				if (e.key === "Enter") {
					e.preventDefault();
					if (close_request_active) return;
					if (!$root.find(".nozom-close-btn-close").prop("disabled")) do_close();
					return;
				}
				if (e.key === "Escape") return;
				if (/^\d$/.test(e.key) || e.key === "Backspace" || e.key === "c" || e.key === "C" || e.key === ".") {
					e.preventDefault();
					apply_key(e.key === "c" ? "C" : e.key);
					refresh_counts($root);
				}
			});
		dialog.$wrapper.on("hide.bs.modal", () => {
			$(document).off("keydown.nozom_close_period");
		});
		// STAGE48: UI affordance only. Never send an unverified hardware/print command.
        $root.find(".nz48-open-drawer").on("click", () => {
            const ar = String(nozom_pos.i18n?.get?.() || frappe.boot?.lang || "").toLowerCase().startsWith("ar");
            frappe.msgprint({
                title: ar ? "درج الكاشير غير مرتبط" : __("Cash drawer not connected"),
                message: ar ? "يلزم ربط درج الكاشير بمحطة طباعة تدعم فتح الدرج قبل تفعيل هذا الزر." : __("Connect a supported cash drawer through a verified print station before using this action."),
                indicator: "orange"
            });
        });
		$root.find(".nozom-close-btn-cancel").on("click", () => dialog.hide());
		$root.find(".nozom-close-btn-close").on("click", () => do_close());
	}

	function build_report_html(data) {
		/* NOZOM STAGE83 — Bilingual monochrome 80mm receipt */
		const currency = data.currency || 'AED';
		const cash = data.cash || {};
		const sales = data.sales || {};
		const text = (value) => value === undefined || value === null || value === '' ? '—' : esc(String(value));
		const amount = (value) => value === undefined || value === null || value === '' ? '—' : money(value, currency);
		const date = (value) => value ? text(frappe.datetime.str_to_user(value)) : '—';
		const cell = (ar, en) => `<span class="nz82-pair"><b lang="ar" dir="rtl">${ar}</b><small lang="en" dir="ltr">${en}</small></span>`;
		const row = (ar, en, value, extraClass = '') => `<div class="nz82-row ${extraClass}">${cell(ar,en)}<strong class="nz82-value" dir="ltr">${value}</strong></div>`;
		const section = (ar,en) => `<h2 class="nz82-section">${cell(ar,en)}</h2>`;
		const denominationRows = (data.denominations || data.cash_denominations || [])
			.map((r) => {
				const qty = cint(r.qty);
				const denominator = flt(r.denomination);
				const value = r.amount == null ? flt(denominator * qty, 2) : r.amount;
				return row(text(r.denomination) + ' × ' + text(qty), 'Denomination × Quantity', amount(value));
			}).join('');
		const paymentRows = (data.payments || []).map(p => {
			const mode = String(p.mode_of_payment || '');
			const known = {'Cash':['نقدي','Cash'], 'Credit Card':['بطاقة ائتمان','Credit Card'], 'Card':['بطاقة','Card'], 'Bank Transfer':['تحويل بنكي','Bank Transfer']};
			const labels = known[mode] || [mode, mode];
			// Show the saved closing amount, not a guessed total based on the sales invoice.
			return row(text(labels[0]), text(labels[1]), amount(p.closing_amount ?? p.expected_amount));
		}).join('');
		const count = data.invoice_count == null ? '—' : text(data.invoice_count);
		const present = (field, fallback) => field == null ? fallback : field;
		const gross = present(sales.gross_sales, data.gross_sales);
		const discount = present(sales.discount, data.discount);
		const net = present(sales.net_sales, data.net_total);
		const returns = present(sales.returns, data.returns);
		const total = present(sales.grand_total, data.grand_total);
		return `<style id="nz82-print-css">
        /* NOZOM STAGE83 — 80mm mono receipt, bilingual */
        @page{margin:0}
        html,body{margin:0!important;padding:0!important;background:#fff!important;color:#000!important}
        #nz82-report{width:76mm!important;max-width:76mm!important;min-width:0!important;margin:0 auto!important;padding:2mm 2mm 3mm!important;box-sizing:border-box!important;background:#fff!important;color:#000!important;font-family:Tahoma,Arial,"Noto Sans Arabic",sans-serif!important;font-size:10px!important;line-height:1.35!important;direction:rtl!important}
        #nz82-report *,#nz82-report *:before,#nz82-report *:after{box-sizing:border-box!important;color:#000!important;background:transparent!important;box-shadow:none!important;text-shadow:none!important;border-radius:0!important;print-color-adjust:economy!important;-webkit-print-color-adjust:economy!important}
        #nz82-report .nz82-header{display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:center!important;gap:2px!important;margin:0 0 5px!important;padding:0 0 5px!important;border-bottom:1px solid #000!important;text-align:center!important}
        #nz82-report .nz82-brand{font-size:17px!important;letter-spacing:.3px!important;font-weight:900!important;direction:ltr!important}
        #nz82-report .nz82-sub{font-size:7px!important;direction:ltr!important}
        #nz82-report .nz82-reportname{text-align:center!important;font-weight:800!important;font-size:13px!important}
        #nz82-report .nz82-reportname small{display:block!important;font-size:9px!important;font-weight:500!important;direction:ltr!important}
        #nz82-report .nz82-section{margin:6px 0 2px!important;padding:3px 0!important;border:0!important;border-top:1px dashed #000!important;border-bottom:1px dashed #000!important;break-after:avoid!important;page-break-after:avoid!important}
        #nz82-report .nz82-section .nz82-pair{display:flex!important;flex-direction:row!important;align-items:center!important;justify-content:space-between!important;gap:6px!important}
        #nz82-report .nz82-section .nz82-pair b{font-size:10px!important}
        #nz82-report .nz82-section .nz82-pair small{font-size:9px!important}
        #nz82-report .nz82-row{display:flex!important;align-items:center!important;justify-content:space-between!important;gap:6px!important;min-height:0!important;padding:3px 0!important;margin:0!important;border:0!important;border-bottom:1px dotted #999!important;break-inside:avoid!important;page-break-inside:avoid!important}
        #nz82-report .nz82-pair{display:flex!important;flex-direction:column!important;gap:0!important;min-width:0!important;flex:1 1 auto!important;line-height:1.2!important;overflow-wrap:anywhere!important}
        #nz82-report .nz82-pair b{font-size:10px!important;font-weight:700!important}
        #nz82-report .nz82-pair small{font-size:8px!important;direction:ltr!important;text-align:right!important}
        #nz82-report .nz82-value{flex:0 1 45%!important;max-width:45%!important;min-width:0!important;font-size:10px!important;font-weight:700!important;font-variant-numeric:tabular-nums!important;text-align:left!important;overflow-wrap:anywhere!important;unicode-bidi:isolate!important}
        #nz82-report .nz82-total{margin-top:2px!important;padding:4px 0!important;border-top:1px solid #000!important;border-bottom:1px solid #000!important;font-weight:900!important}
        #nz82-report .nz82-total .nz82-value{font-size:11px!important}
        #nz82-report .nz82-empty{font-size:9px!important;padding:3px 0!important;text-align:center!important}
        #nz82-report .nz82-note{display:block!important;margin:8px 0 0!important;padding:5px 0 0!important;border-top:1px dashed #000!important;font-size:8px!important;overflow-wrap:anywhere!important}
        #nz82-report .nz82-note>div{margin:3px 0!important}
        @media print{html,body{width:80mm!important;margin:0!important;padding:0!important}#nz82-report{width:76mm!important;margin:0 auto!important;padding:2mm 2mm 3mm!important}#nz82-report .nz82-section{break-inside:avoid!important}}

		</style><article id="nz82-report" lang="ar" dir="rtl">
		<header class="nz82-header"><div class="nz82-reportname">تقرير إقفال الفترة<small>POS Period Closing Report</small></div><div><div class="nz82-brand">NOZOM POS</div><div class="nz82-sub">BUSINESS SYSTEMS. CONNECTED.</div></div></header>
		${section('بيانات الوردية','Shift details')}
		${row('الشركة','Company',text(data.company))}
		${row('نقطة البيع','POS profile',text(data.pos_profile))}
		${row('الكاشير','Cashier',text(data.user))}
		${row('قيد الفتح','Opening entry',text(data.pos_opening_entry))}
		${row('قيد الإقفال','Closing entry',text(data.name))}
		${row('وقت الفتح','Opening time',date(data.period_start_date))}
		${row('وقت الإقفال','Closing time',date(data.period_end_date))}
		${section('ملخص المبيعات','Sales summary')}
		${row('عدد الفواتير','Invoice count',count)}
		${row('إجمالي المبيعات','Gross sales',amount(gross))}
		${row('الخصم','Discounts',amount(discount))}
		${row('صافي المبيعات','Net sales',amount(net))}
		${row('المرتجعات','Returns',amount(returns))}
		${row('إجمالي الفترة','Period total',amount(total),'nz82-total')}
		${section('تسديدات المبيعات','Sales receipts / Payments')}
		${paymentRows || '<div class="nz82-empty">لا توجد تسديدات مسجلة / No recorded payments</div>'}
		${section('جرد النقدية','Cash count')}
		${denominationRows || '<div class="nz82-empty">لا توجد فئات نقدية مسجلة / No denomination breakdown available</div>'}
		${row('نقدية الافتتاح','Opening cash',amount(cash.opening_cash))}
		${row('النقدية المتوقعة','Expected cash',amount(cash.expected_cash))}
		${row('النقدية الفعلية','Actual cash',amount(cash.actual_cash ?? data.actual_cash),'nz82-total')}
		${row('الفرق','Difference',amount(cash.difference ?? data.cash_difference))}
		<footer class="nz82-note"><div>وقت الطباعة / Printed at: <span dir="ltr">${date(frappe.datetime.now_datetime())}</span></div><div>المستخدم / Printed by: <span dir="ltr">${text(frappe.session.user)}</span></div></footer>
		</article>`;
	}

	function print_closing(data) {
		const html = build_report_html(data);
		if (nozom_pos.offline?.local_print?.open_print_window) {
			nozom_pos.offline.local_print.open_print_window(__("Closing Report"), html);
		} else {
			const w = window.open("", "_blank", "width=420,height=640");
			if (!w) {
				frappe.msgprint(__("Please allow pop-ups to print."));
				return;
			}
			w.document.write(
				`<!DOCTYPE html><html><head><title>${esc(__("Closing Report"))}</title>
				<style>body{font-family:sans-serif;font-size:13px;margin:12px}h1{font-size:16px}h2{font-size:14px;margin:10px 0 4px}
				.row,.meta{display:flex;justify-content:space-between;gap:8px;margin:2px 0}.muted{color:#666;font-size:11px}</style>
				</head><body>${html}<script>window.onload=function(){setTimeout(function(){window.print();},120);}</script></body></html>`
			);
			w.document.close();
		}
	}

	async function exit_to_desktop(controller) {
		try {
			if (nozom_pos.offline?.status_ui?.is_fullscreen?.()) {
				await nozom_pos.offline.status_ui.toggle_fullscreen();
			}
		} catch (e) {
			/* ignore */
		}
		try {
			await controller.clear_local_cart?.();
		} catch (e) {
			/* ignore */
		}
		nozom_pos.i18n?.restore_desk_language?.();
		dialog?.hide();
		frappe.set_route("");
	}

	let logging_out = false;

	function clear_transient_pos_state(controller) {
		if (!controller) return;
		try {
			controller.nozom_period_closed = false;
			controller.nozom_close_in_progress = false;
			controller.nozom_last_closing = null;
			controller.pos_opening = null;
			controller.unlock_closed_pos_workspace?.();
		} catch (e) {
			/* ignore */
		}
		try {
			controller.clear_local_cart?.();
		} catch (e) {
			/* ignore */
		}
		// Keep POS language preference (localStorage) intact.
	}

	async function logout_user($btn) {
		if (logging_out) return;
		logging_out = true;

		const $logout_btn = $btn?.length ? $btn : dialog?.$wrapper?.find?.(".nozom-close-btn-logout");
		if ($logout_btn?.length) {
			$logout_btn.prop("disabled", true).text(__("Logging out..."));
		}
		dialog?.$wrapper?.find?.(".nozom-close-btn-desktop, .nozom-close-btn-open-new, .nozom-close-btn-print")
			?.prop?.("disabled", true);

		// Exit fullscreen — never block logout on Fullscreen API errors
		try {
			if (nozom_pos.offline?.status_ui?.is_fullscreen?.()) {
				await nozom_pos.offline.status_ui.toggle_fullscreen();
			} else if (document.fullscreenElement || document.webkitFullscreenElement) {
				const exit =
					document.exitFullscreen ||
					document.webkitExitFullscreen ||
					document.mozCancelFullScreen ||
					document.msExitFullscreen;
				if (exit) await exit.call(document);
			}
		} catch (e) {
			console.warn("NOZOM POS logout fullscreen:", e);
		}

		clear_transient_pos_state(state?.controller);

		try {
			dialog?.hide();
		} catch (e) {
			/* ignore */
		}

		// Match Desk logout: mark logged_out then POST to whitelist method "logout"
		try {
			if (frappe.app) frappe.app.logged_out = true;
		} catch (e) {
			/* ignore */
		}

		const go_login = () => {
			window.location.href = "/login";
		};

		// Prefer the same call Desk uses inside frappe.app.logout (without confirm —
		// user already chose Logout on the post-close dialog).
		try {
			await frappe.call({
				method: "logout",
				freeze: false,
			});
		} catch (e) {
			console.warn("NOZOM POS logout call:", e);
		}

		go_login();

		// Hard fallback if navigation is blocked somehow
		setTimeout(() => {
			if (!/\/login(?:\/|$|\?)/.test(window.location.pathname + window.location.search)) {
				window.location.href = "/login";
			}
		}, 2500);
	}

	function post_close_html(result) {
		const closed_at = result.period_end_date
			? frappe.datetime.str_to_user(result.period_end_date)
			: "";
		return `
			<div class="nozom-close-success nozom-checkout-success">
				<div class="nozom-checkout-success__icon">✓</div>
				<div class="nozom-checkout-success__title">${esc(__("Period Closed Successfully"))}</div>
				<div class="nz-success-summary">
					<div class="nz-sum-row"><span>${esc(__("Closing Entry"))}</span><strong>${esc(
						result.name
					)}</strong></div>
					<div class="nz-sum-row"><span>${esc(__("Closed At"))}</span><strong dir="ltr">${esc(
						closed_at
					)}</strong></div>
				</div>
				<div class="nozom-checkout-success__actions nozom-close-actions--post">
					<button type="button" class="nz-success-btn nozom-close-btn-desktop">${esc(
						__("Exit to Desktop")
					)}</button>
					<button type="button" class="nz-success-btn nozom-close-btn-logout">${esc(__("Logout"))}</button>
					<button type="button" class="nz-success-btn nozom-close-btn-open-new">${esc(
						__("Open New Period")
					)}</button>
					<button type="button" class="nz-success-btn nozom-close-btn-print">${esc(
						__("Print Current Closing")
					)}</button>
				</div>
			</div>
		`;
	}

	function show_post_close_success(controller) {
		dialog.set_title(__("Period Closed Successfully"));
		dialog.$wrapper
			.removeClass("nozom-close-period-dialog")
			.addClass("nozom-post-close-dialog nozom-checkout-dialog");
		dialog.$wrapper.find(".modal-dialog").css({ width: "420px", "max-width": "min(420px, 94vw)" });
		dialog.$wrapper.find(".modal-header .btn-modal-close, .modal-header .close").hide();
		dialog.disable_primary_action?.();
		const $body = dialog.$wrapper.find(".modal-body");
		$body.html(post_close_html(state.result));
		/* NOZOM STAGE81 — Compact post-close success dialog */
		const compactPostCloseCss = `
			.nozom-post-close-dialog .modal-dialog,
			.nozom-post-close-dialog .modal-content {height:auto!important;min-height:0!important;}
			.nozom-post-close-dialog .modal-content {max-height:calc(100dvh - 36px)!important;overflow:hidden!important;}
			.nozom-post-close-dialog .modal-body {height:auto!important;min-height:0!important;flex:0 1 auto!important;
				max-height:calc(100dvh - 56px)!important;overflow-y:auto!important;padding:16px 20px 20px!important;}
			.nozom-post-close-dialog .nozom-close-success,
			.nozom-post-close-dialog .nozom-checkout-success {height:auto!important;min-height:0!important;max-height:none!important;
				margin:0!important;padding-bottom:0!important;flex:0 1 auto!important;}
			.nozom-post-close-dialog .nozom-close-actions--post {margin-bottom:0!important;padding-bottom:0!important;}
		`;
		if (!dialog.$wrapper.find('style[data-nz-stage81]').length) {
			const $style = $('<style>').attr('data-nz-stage81', '1').text(compactPostCloseCss);
			dialog.$wrapper.append($style);
		}

		$body.find(".nozom-close-btn-desktop").on("click", () => exit_to_desktop(controller));
		$body.find(".nozom-close-btn-logout").on("click", function () {
			logout_user($(this));
		});
		$body.find(".nozom-close-btn-open-new").on("click", () => {
			dialog.hide();
			open_period_popup(controller, {
				company: state.preview.opening.company,
				pos_profile: state.preview.opening.pos_profile,
				after_close: true,
			});
		});
		$body.find(".nozom-close-btn-print").on("click", () => print_current_closing());
		nozom_pos.i18n?.apply_direction?.(nozom_pos.i18n.get());
		dialog.$wrapper.css("z-index", 1060);
	}

	function show_merge_processing(closing_name) {
		dialog.set_title(__("Closing is processing"));
		const $body = dialog.$wrapper.find(".modal-body");
		$body.html(`
			<div class="nozom-close-success nozom-checkout-success">
				<div class="nozom-checkout-success__title">${esc(__("Closing is processing"))}</div>
				<div class="nz-success-summary">
					<div class="nz-sum-row"><span>${esc(__("Closing Entry"))}</span><strong>${esc(
						closing_name || ""
					)}</strong></div>
					<div class="nz-sum-row"><span>${esc(__("Status"))}</span><strong>${esc(
						__("Queued")
					)}</strong></div>
				</div>
				<p class="text-muted" style="margin-top:12px;text-align:center;">${esc(
					__("POS invoices are being consolidated. Please wait.")
				)}</p>
			</div>
		`);
		dialog.disable_primary_action?.();
	}

	async function wait_for_merge_complete(closing_name, { timeout_ms = 10 * 60 * 1000 } = {}) {
		const deadline = Date.now() + timeout_ms;
		let last = null;

		const poll_once = async () => {
			const r = await frappe.call({
				method: "nozom_pos.api.closing.get_closing_entry_status",
				args: { closing_entry: closing_name },
				freeze: false,
			});
			last = r.message;
			return last;
		};

		return await new Promise((resolve, reject) => {
			let settled = false;
			const finish = (fn, value) => {
				if (settled) return;
				settled = true;
				try {
					frappe.realtime.off("closing_process_complete", on_rt);
				} catch (e) {
					/* ignore */
				}
				clearInterval(timer);
				fn(value);
			};

			const on_rt = async () => {
				try {
					const row = await poll_once();
					if (row?.status === "Submitted" || row?.status === "Failed") {
						finish(resolve, row);
					}
				} catch (e) {
					finish(reject, e);
				}
			};

			frappe.realtime.on("closing_process_complete", on_rt);

			const timer = setInterval(async () => {
				try {
					if (Date.now() > deadline) {
						finish(resolve, last || { name: closing_name, status: "Queued" });
						return;
					}
					const row = await poll_once();
					if (row?.status === "Submitted" || row?.status === "Failed") {
						finish(resolve, row);
					}
				} catch (e) {
					finish(reject, e);
				}
			}, 2000);

			poll_once().then((row) => {
				if (row?.status === "Submitted" || row?.status === "Failed") {
					finish(resolve, row);
				}
			}).catch((e) => finish(reject, e));
		});
	}

	function is_completed_state(message) {
		return Boolean(message && (message.completed || message.status === "Submitted"));
	}

	function is_processing_state(message) {
		return Boolean(
			message &&
				!message.ambiguous &&
				(message.processing ||
					message.queued ||
					message.status === "Queued" ||
					message.status === "Processing")
		);
	}

	function is_retryable_state(message) {
		if (!message || message.ambiguous || is_completed_state(message) || is_processing_state(message)) {
			return false;
		}
		if (message.status === "Retryable" || message.reason === "DB_LOCK_TIMEOUT") return true;
		return Boolean(message.retryable && message.closing_entry && message.status !== "Failed");
	}

	function is_ambiguous_close_error(err) {
		const xhr = err?.xhr || err;
		const status = cint(xhr?.status);
		const text = [
			err?.message,
			err?.statusText,
			xhr?.statusText,
			xhr?.responseText,
			typeof err?.exc === "string" ? err.exc : "",
		]
			.filter(Boolean)
			.join(" ")
			.toLowerCase();
		if (status === 0 || status === 502 || status === 504) return true;
		if (text.includes("timeout") || text.includes("querytimeouterror")) return true;
		if (text.includes("lock wait") || text.includes("1205")) return true;
		return false;
	}

	async function reconcile_opening(opening_name) {
		if (!opening_name) return null;
		const r = await frappe.call({
			method: "nozom_pos.api.closing.get_closing_state_for_opening",
			args: { pos_opening_entry: opening_name },
			freeze: false,
		});
		return r.message || null;
	}

	function show_retryable(result) {
		const name = result.closing_entry || result.name || "";
		dialog.set_title(__("Closing Not Finished"));
		const $body = dialog.$wrapper.find(".modal-body");
		$body.html(`
			<div class="nozom-close-success nozom-checkout-success">
				<div class="nozom-checkout-success__title">${esc(__("Closing Not Finished"))}</div>
				<div class="nz-success-summary">
					<div class="nz-sum-row"><span>${esc(__("Closing Entry"))}</span><strong>${esc(name)}</strong></div>
					<div class="nz-sum-row"><span>${esc(__("Status"))}</span><strong>${esc(
						result.document_status || __("Draft")
					)}</strong></div>
				</div>
				<p class="text-muted" style="margin-top:12px;text-align:center;">${esc(
					result.error_message ||
						__("The closing was saved. Retry uses the same Closing Entry.")
				)}</p>
				<div class="nozom-checkout-success__actions nozom-close-actions--post">
					<button type="button" class="nz-success-btn nozom-close-btn-retry">${esc(__("Retry Closing"))}</button>
				</div>
			</div>
		`);
		$body.find(".nozom-close-btn-retry").on("click", () => do_close());
	}

	function show_ambiguous(result) {
		frappe.msgprint({
			title: __("POS Closing Needs Review"),
			indicator: "orange",
			message:
				result.error_message ||
				__("More than one POS Closing Entry exists for this opening."),
		});
	}

	function show_real_failure(message) {
		frappe.msgprint({
			title: __("POS Closing Failed"),
			indicator: "red",
			message: message || __("Could not close POS period."),
		});
	}

	async function finish_close(controller, result) {
		state.result = result;
		if (result?.ambiguous) {
			controller.fail_nozom_close?.();
			show_ambiguous(result);
			return;
		}
		if (is_retryable_state(result)) {
			controller.fail_nozom_close?.();
			show_retryable(result);
			return;
		}
		if (is_processing_state(result)) {
			const closing_name = result.closing_entry || result.name;
			if (!closing_name) {
				controller.fail_nozom_close?.();
				show_retryable({
					...result,
					error_message: __(
						"Closing is processing. Wait a moment, then retry. A new closing will not be created."
					),
				});
				return;
			}
			frappe.dom.unfreeze();
			show_merge_processing(closing_name);
			const merged = await wait_for_merge_complete(closing_name);
			state.result = { ...result, ...merged };
			if (is_completed_state(state.result) || state.result?.status === "Submitted") {
				result = state.result;
			} else if (state.result?.status === "Failed") {
				controller.fail_nozom_close?.();
				show_real_failure(
					(state.result.error_message || "").trim() || __("Could not close POS period.")
				);
				return;
			} else {
				controller.fail_nozom_close?.();
				show_merge_processing(closing_name);
				return;
			}
		}
		if (result?.status === "Failed" && !is_completed_state(result)) {
			controller.fail_nozom_close?.();
			if (result.retryable && (result.closing_entry || result.name)) {
				show_retryable(result);
				return;
			}
			show_real_failure((result.error_message || "").trim() || __("Could not close POS period."));
			return;
		}
		if (!is_completed_state(result)) {
			controller.fail_nozom_close?.();
			show_real_failure(__("Could not close POS period."));
			return;
		}

		state.closed = true;
		controller.complete_nozom_close?.({
			result: state.result,
			preview: state.preview,
			cash_denominations: cash_payload(),
		});
		try {
			frappe.hide_msgprint?.();
		} catch (e) {
			/* ignore */
		}
		show_post_close_success(controller);
	}

	async function do_close() {
		if (close_request_active) return;
		if (!state?.preview || !state?.controller) return;
		if (state.count_mode === "total" && !valid_direct_total()) {
			frappe.msgprint(__("Enter a valid cash total."));
			return;
		}
		if (!is_online()) {
			frappe.msgprint(__("Closing the POS requires an online connection."));
			return;
		}
		const counts = await pending_counts();
		if (counts.pending_sales > 0) {
			frappe.msgprint(__("POS cannot be closed while offline sales are waiting to sync."));
			return;
		}

		const controller = state.controller;
		const opening_name = controller.pos_opening;
		// Stage 66: read-only server gate before starting the real closing flow.
		// The server submit hook remains the authoritative fail-closed guard.
		// Never submit or silently alter counted cash when prior collections exist.
		close_request_active = true;
		dialog?.$wrapper?.find?.(".nozom-close-btn-close").prop("disabled", true);
		try {
			const review = await frappe.call({
				method: "nozom_pos.api.closing.get_prior_collection_closing_review",
				args: {
					pos_opening_entry: opening_name,
					payment_reconciliation: payment_payload(state.preview),
					cash_denominations: cash_payload(),
				},
				freeze: false,
			});
			if (!review?.message || review.message.prior_collection_blocked !== false) {
				frappe.msgprint({
					title: prior_collections_text("Previous-period collections need reconciliation", "تحصيلات الفترات السابقة تحتاج تسوية"),
					indicator: "orange",
					message: prior_collections_text(
						"Closing is blocked until previous-period receipts are safely included in the native closing reconciliation. No closing was submitted.",
						"الإقفال موقوف حتى تُدمج تحصيلات الفترات السابقة بأمان في التسوية المحاسبية الأصلية. لم يتم اعتماد أي إقفال."
					),
				});
				return;
			}
		} catch (e) {
			show_real_failure(e.message || prior_collections_text(
				"Could not verify closing reconciliation. No closing was submitted.",
				"تعذّر التحقق من تسوية الإقفال. لم يتم اعتماد أي إقفال."
			));
			return;
		} finally {
			close_request_active = false;
			dialog?.$wrapper?.find?.(".nozom-close-btn-close").prop("disabled", false);
		}
		close_request_active = true;
		dialog?.$wrapper?.find?.(".nozom-close-btn-close").prop("disabled", true);
		controller.begin_nozom_close?.();

		try {
			frappe.dom.freeze(__("Closing period..."));
			let message = null;
			try {
				const r = await frappe.call({
					method: "nozom_pos.api.closing.submit_closing_entry",
					args: {
						pos_opening_entry: opening_name,
						payment_reconciliation: payment_payload(state.preview),
						period_end_date: state.preview.period_end_date,
						cash_denominations: cash_payload(),
					},
					freeze: false,
				});
				message = r.message;
			} catch (e) {
				if (!is_ambiguous_close_error(e)) throw e;
				try {
					message = await reconcile_opening(opening_name);
				} catch (reconcile_error) {
					throw e;
				}
				if (!message || message.reason === "NOT_FOUND") throw e;
			}
			await finish_close(controller, message);
		} catch (e) {
			controller.fail_nozom_close?.();
			let recovered = null;
			if (is_ambiguous_close_error(e)) {
				try {
					recovered = await reconcile_opening(opening_name);
				} catch (reconcile_error) {
					recovered = null;
				}
			}
			if (recovered && recovered.reason !== "NOT_FOUND") {
				await finish_close(controller, recovered);
			} else {
				const msg =
					e.message ||
					e.exc?.split?.("\n")?.filter?.(Boolean)?.pop?.() ||
					__("Could not close POS period.");
				show_real_failure(msg);
			}
		} finally {
			close_request_active = false;
			if (!state?.closed) {
				dialog?.$wrapper?.find?.(".nozom-close-btn-close").prop("disabled", false);
			}
			frappe.dom.unfreeze();
		}
	}

	function print_current_closing() {
		const closing = state.result || state.controller?.nozom_last_closing?.result;
		const preview = state.preview || state.controller?.nozom_last_closing?.preview;
		if (!closing) {
			frappe.msgprint(__("Closing report data is unavailable."));
			return;
		}
		frappe
			.call({
				method: "nozom_pos.api.closing.get_closing_report_data",
				args: { closing_entry: closing.name },
				freeze: false,
			})
			.then((rr) => {
				print_closing({
					...rr.message,
					sales: preview?.sales,
					cash_denominations: closing.cash_denominations,
					actual_cash: closing.actual_cash,
					cash_difference: closing.cash_difference,
				});
			})
			.catch(() => {
				print_closing({
					...closing,
					company: preview?.opening?.company,
					currency: preview?.currency,
					cash: {
						opening_cash: preview?.cash?.opening_cash,
						expected_cash: preview?.cash?.expected_cash,
						actual_cash: closing.actual_cash,
						difference: closing.cash_difference,
					},
					invoice_count: preview?.invoice_count,
				});
			});
	}

	async function open(controller) {
		if (!controller?.pos_opening) {
			frappe.msgprint(__("No active POS Opening Entry."));
			return;
		}

		if (!cd()) {
			frappe.msgprint(__("Cash count UI is unavailable."));
			return;
		}

		state = {
			controller,
			preview: null,
			result: null,
			closed: false,
			denoms: cd().empty_map(),
			selected_denom: 1000,
			count_mode: "denoms",
			direct_total: "",
		};

		dialog = new frappe.ui.Dialog({
			title: __("Close Period"),
			size: "extra-large",
			static: true,
			fields: [{ fieldname: "html", fieldtype: "HTML" }],
		});
		dialog.$wrapper.addClass("nozom-pos-centered-dialog nozom-close-period-dialog");
		dialog.$wrapper.find(".modal-footer").hide();
		dialog.show();
		nozom_pos.i18n?.apply_direction?.(nozom_pos.i18n.get());

		const $body = dialog.fields_dict.html.$wrapper;
		$body.html(`<div class="text-muted" style="padding:1rem;">${esc(__("Loading..."))}</div>`);

		const online = is_online();
		const counts = await pending_counts();
		const meta = { online, pending_sales: counts.pending_sales, local_drafts: counts.local_drafts };

		if (!online) {
			$body.html(`
				<div class="nozom-close-period">
					${warnings_html(meta)}
					<div class="nozom-close-actions">
						<button type="button" class="btn nozom-close-btn-cancel">${esc(__("Cancel"))}</button>
					</div>
				</div>`);
			$body.find(".nozom-close-btn-cancel").on("click", () => dialog.hide());
			return;
		}

		try {
			frappe.dom.freeze(__("Loading closing summary..."));
			const r = await frappe.call({
				method: "nozom_pos.api.closing.get_closing_preview",
				args: { pos_opening_entry: controller.pos_opening },
				freeze: false,
			});
			state.preview = r.message || {};
			// Ensure safe defaults for legacy / partial payloads
			state.preview.opening = state.preview.opening || {};
			state.preview.session = state.preview.session || {};
			state.preview.cash = state.preview.cash || {};
			state.preview.payments = state.preview.payments || [];
			state.preview.sales = state.preview.sales || {};
			if (state.preview.cash.opening_cash == null && state.preview.session.opening_cash_total != null) {
				state.preview.cash.opening_cash = state.preview.session.opening_cash_total;
			}
			$body.html(main_html(state.preview, meta));
			bind_main($body, meta);
			nozom_pos.i18n?.apply_direction?.(nozom_pos.i18n.get());
		} catch (e) {
			const detail =
				e.message ||
				e.exc?.split?.("\n")?.filter?.(Boolean)?.pop?.() ||
				__("Could not load closing summary.");
			$body.html(`
				<div class="nozom-close-warn is-danger">
					${esc(detail)}
					<div class="muted" style="margin-top:0.35rem;">${esc(__("Opening Entry"))}: <strong>${esc(
				controller.pos_opening || ""
			)}</strong></div>
				</div>
				<div class="nozom-close-actions">
					<button type="button" class="btn nozom-close-btn-cancel">${esc(__("Cancel"))}</button>
				</div>`);
			$body.find(".nozom-close-btn-cancel").on("click", () => dialog.hide());
		} finally {
			frappe.dom.unfreeze();
		}
	}

	async function open_period_popup(controller, opts = {}) {
		const cd = nozom_pos.cash_denom;
		if (!cd) {
			frappe.msgprint(__("Cash count UI is unavailable."));
			return;
		}

		const online = is_online();
		let defaults = {};
		try {
			if (online) {
				const r = await frappe.call({
					method: "nozom_pos.api.closing.get_opening_defaults",
					args: {
						pos_profile: opts.pos_profile || controller.pos_profile,
						company: opts.company || controller.company,
					},
					freeze: false,
				});
				defaults = r.message || {};
			} else {
				defaults = {
					company: opts.company || controller.company,
					pos_profile: opts.pos_profile || controller.pos_profile,
					user: frappe.session.user,
					posting_date: frappe.datetime.get_today(),
					posting_time: "",
					payments: [],
				};
			}
		} catch (e) {
			defaults = {
				company: opts.company || controller.company,
				pos_profile: opts.pos_profile || controller.pos_profile,
				user: frappe.session.user,
				payments: [],
			};
		}

		const open_state = {
			defaults,
			denoms: cd.empty_map(),
			selected_denom: 1000,
			count_mode: "denoms",
			direct_total: "",
			submitting: false,
			idempotency_key:
				(window.crypto && crypto.randomUUID && crypto.randomUUID()) ||
				`open-${Date.now()}-${Math.random().toString(16).slice(2)}`,
		};

		const currency = defaults.currency || undefined;

		function opening_html() {
            const pay_rows = (defaults.payments || []).map((p) => {
                const cash = (p.type || "") === "Cash";
                const value = cash ? opening_actual() : flt(p.opening_amount);
                return `<div class="nz51-payment-line"><span>${esc(__(p.mode_of_payment))}</span><strong class="nozom-open-pay-amt" data-mode="${esc(p.mode_of_payment)}" data-cash="${cash ? 1 : 0}" dir="ltr">${cd.money(value,currency)}</strong></div>`;
            }).join("");
            const can_open = online && defaults.pos_profile && defaults.company && !defaults.existing_open;
            const warn = !online
                ? `<div class="nozom-close-warn is-danger">${esc(__("Opening a POS period requires an online connection."))}</div>`
                : defaults.existing_open
                ? `<div class="nozom-close-warn is-danger">${esc(__("POS Opening Entry {0} is already open. Close it before opening a new period.", [defaults.existing_open.name]))}</div>` : "";
            const icon = (which) => ({
                open: '<path d="M8 10V7a4 4 0 0 1 8 0"/><rect x="5" y="10" width="14" height="11" rx="2"/>',
                cancel: '<path d="M18 6 6 18M6 6l12 12"/>',
                drawer: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M10 15h4"/>'
            })[which];
            const button_icon = (which) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon(which)}</svg>`;
            return `
            <style>
            /* NOZOM STAGE51 OPENING TWO-COLUMN TOUCH UI */
            .nozom-open-period-dialog .modal-content,.nozom-open-period-dialog .modal-body{min-height:0!important;height:auto!important;max-height:calc(100dvh - 24px)!important}
            .nz51-open{font-family:inherit;max-height:calc(100dvh - 105px);overflow:auto;padding:6px;box-sizing:border-box}
            .nz51-open *{box-sizing:border-box}
            .nz51-layout{display:grid;grid-template-columns:minmax(0,1.12fr) minmax(0,1fr);gap:12px;align-items:start}
            .nz51-left,.nz51-right{min-width:0;display:flex;flex-direction:column;gap:10px}
            .nz51-card{border:1px solid #d6e2ed;border-radius:13px;padding:12px;background:#f8fbff;color:#163148;min-width:0}
            .nz51-meta{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
            .nz51-meta .nz51-item{padding:8px;background:#fff;border-radius:10px;min-width:0;overflow-wrap:anywhere}
            .nz51-meta small{display:block;color:#637c8e;font-size:11px;margin-bottom:4px}
            .nz51-meta strong{display:block;font-size:13px}
            .nz51-payment-line{display:flex;justify-content:space-between;gap:14px;padding:7px 4px;border-bottom:1px solid #e2eaf0;align-items:center}
            .nz51-payment-line:last-child{border-bottom:0}
            .nz51-right{border:1px solid #d6e2ed;border-radius:14px;padding:10px;background:#fff}
            .nz51-modes{display:grid;grid-template-columns:1fr 1fr;gap:8px}
            .nz51-mode{border:1.5px solid #b9cddd;background:white;color:#23405a;border-radius:10px;min-height:45px;font-weight:700;cursor:pointer}
            .nz51-mode.is-active{background:#1c51d6;border-color:#1c51d6;color:#fff;box-shadow:0 2px 7px #1c51d633}
            .nz51-denoms[hidden],.nz51-direct[hidden],.nz51-error[hidden]{display:none!important}
            .nz51-open .nozom-denom-tiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
            .nz51-open .nozom-denom-row{min-width:0;min-height:38px;padding:6px 2px;border-radius:8px;font-size:12px}
            .nz51-open .nozom-close-keypad{display:grid;gap:5px}
            .nz51-open .nozom-close-keypad__row{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px}
            .nz51-open .nozom-close-key{min-height:45px;padding:5px;border-radius:8px;font-size:19px}
            .nz51-direct{padding:10px 0}
            .nz51-direct-input{display:block;width:100%;min-height:66px;text-align:center;font-size:30px;font-weight:750;border:2px solid #2b80d7;border-radius:12px;color:#143c58;direction:ltr;background:white;outline-offset:2px}
            .nz51-direct-label{font-size:13px;font-weight:650;color:#496277;margin-bottom:6px;text-align:center}
            .nz51-decimal{display:block;margin:8px auto 0;border:1px solid #91b3d0;border-radius:8px;min-width:64px;min-height:38px;background:#f2f8ff;font-size:22px;font-weight:700}
            .nz51-error{color:#b4222a;font-size:12px;padding:6px}
            .nz51-total{background:#e4f3fc;border:2px solid #57a4e2;border-radius:12px;padding:10px;text-align:center}
            .nz51-total small{display:block;color:#365f80;font-size:12px}
            .nz51-total strong{display:block;font-size:25px;color:#102f43;margin-top:3px}
            .nz51-actions{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:12px}
            .nz51-actions .btn{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;min-height:74px;padding:7px 4px;border:0;border-radius:11px;font-size:13px;font-weight:750;white-space:normal}
            .nz51-actions .nozom-open-btn-submit{background:#22875a;color:#fff}
            .nz51-actions .nozom-open-btn-cancel{background:#687486;color:#fff}
            .nz51-actions .nz51-drawer-btn{background:#def5e9;color:#176047;border:1px solid #a4d7bb}
            .nz51-actions button:disabled{opacity:.6;cursor:not-allowed}
            @media(max-width:760px){.nz51-layout{grid-template-columns:1fr}.nz51-actions{gap:6px}.nz51-actions .btn{font-size:11px;min-height:67px}}
            </style>
            <div class="nozom-close-period nozom-open-period nz51-open">
                ${warn}
                <div class="nz51-layout">
                    <div class="nz51-left">
                        <div class="nz51-card nz51-meta">
                            <div class="nz51-item"><small>${esc(__("Company"))}</small><strong>${esc(defaults.company || "")}</strong></div>
                            <div class="nz51-item"><small>${esc(__("POS Profile"))}</small><strong>${esc(defaults.pos_profile || "")}</strong></div>
                            <div class="nz51-item"><small>${esc(__("Cashier"))}</small><strong>${esc(defaults.user || frappe.session.user)}</strong></div>
                            <div class="nz51-item"><small>${esc(__("Opening Date"))}</small><strong>${esc(frappe.datetime.str_to_user(defaults.posting_date || ""))}</strong></div>
                            <div class="nz51-item"><small>${esc(__("Opening Time"))}</small><strong dir="ltr">${esc(defaults.posting_time || "")}</strong></div>
                        </div>
                        <div class="nz51-card">
                            <div style="font-size:13px;font-weight:750;margin-bottom:5px">${esc(__("Opening Cash"))}</div>
                            ${pay_rows || `<div class="muted">${esc(__("No Mode of Payment configured in POS Profile."))}</div>`}
                        </div>
                        <div class="nz51-actions">
                            <button type="button" class="btn nozom-open-btn-submit" ${can_open ? "" : "disabled"}>${button_icon("open")}<span>${esc(__("Open Period"))}</span></button>
                            <button type="button" class="btn nozom-open-btn-cancel">${button_icon("cancel")}<span>${esc(__("Cancel"))}</span></button>
                            <button type="button" class="btn nz51-drawer-btn">${button_icon("drawer")}<span>${esc(opening_label("Open cash drawer", "فتح درج الكاشير"))}</span></button>
                        </div>
                    </div>
                    <div class="nz51-right">
                        <div class="nz51-modes">
                            <button type="button" class="nz51-mode nz51-mode-denom is-active" aria-pressed="true">${esc(opening_label("Denominations", "فئات العملات"))}</button>
                            <button type="button" class="nz51-mode nz51-mode-direct" aria-pressed="false">${esc(opening_label("Enter total", "إدخال الإجمالي"))}</button>
                        </div>
                        <div class="nz51-denoms"><div class="nozom-denom-list">${cd.denom_cols_html(open_state.denoms,open_state.selected_denom,currency)}</div></div>
                        <div class="nz51-direct" hidden>
                            <div class="nz51-direct-label">${esc(opening_label("Total opening cash", "إجمالي النقدية الافتتاحية"))}</div>
                            <input class="nz51-direct-input" type="text" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="${esc(opening_label("Opening cash amount", "مبلغ النقدية الافتتاحية"))}" value="" />
                            <button type="button" class="nz51-decimal" aria-label="${esc(opening_label("Decimal point", "الفاصلة العشرية"))}">.</button>
                            <div class="nz51-error" hidden>${esc(opening_label("Enter a valid non-negative cash amount (two decimals maximum).", "أدخل مبلغ نقدية صحيحًا (بحد أقصى منزلتين عشريتين)."))}</div>
                        </div>
                        <div class="nozom-close-keypad-card">${cd.keypad_html()}</div>
                        <div class="nz51-total"><small>${esc(__("Total Opening Cash"))}</small><strong class="nozom-open-total" dir="ltr">${cd.money(0,currency)}</strong></div>
                    </div>
                </div>
            </div>`;
        }

        function opening_label(en, ar) {
            return String(nozom_pos.i18n?.get?.() || frappe.boot?.lang || 'ar').toLowerCase().startsWith('ar') ? ar : en;
        }

        function opening_actual() {
            return open_state.count_mode === 'direct' ? Number(open_state.direct_total || 0) : cd.total(open_state.denoms);
        }

        function valid_direct_opening() {
            return /^\d+(?:\.\d{1,2})?$/.test(open_state.direct_total) && Number.isFinite(Number(open_state.direct_total)) && Number(open_state.direct_total) <= 999999999;
        }

        function update_open_mode($root, mode) {
            open_state.count_mode = mode;
            if (mode === 'direct') open_state.direct_total = '';
            $root.find('.nz51-denoms').prop('hidden', mode !== 'denoms');
            $root.find('.nz51-direct').prop('hidden', mode !== 'direct');
            $root.find('.nz51-mode-denom').toggleClass('is-active',mode==='denoms').attr('aria-pressed',String(mode==='denoms'));
            $root.find('.nz51-mode-direct').toggleClass('is-active',mode==='direct').attr('aria-pressed',String(mode==='direct'));
            $root.find('.nz51-error').prop('hidden',true);
            $root.find('.nz51-direct-input').val(open_state.direct_total);
            refresh_open_ui($root);
            if (mode === 'direct') $root.find('.nz51-direct-input').trigger('focus');
        }

        function direct_key(key) {
            let v = open_state.direct_total;
            if (key === 'C' || key === 'Clear' || key === 'Escape') v='';
            else if (key === 'Backspace' || key === '⌫') v=v.slice(0,-1);
            else if (key === '.') { if (!v.includes('.')) v=(v||'0')+'.'; }
            else if (/^\d$/.test(key)) {
                if (!v.includes('.') && v === '0') v=key;
                else if (v.length < 12 && (!v.includes('.') || v.split('.')[1].length < 2)) v+=key;
            }
            if (v !== '' && !/^\d*(?:\.\d{0,2})?$/.test(v)) return;
            open_state.direct_total=v;
        }

                        function refresh_open_ui($root) {
            if (open_state.count_mode === 'denoms') {
                $root.find('.nozom-denom-list').html(cd.denom_cols_html(open_state.denoms,open_state.selected_denom,currency));
            }
            const total = opening_actual();
            $root.find('.nozom-open-total').text(cd.money(total,currency));
            $root.find('.nozom-open-pay-amt').each(function () {
                if (cint($(this).attr('data-cash'))) $(this).text(cd.money(total,currency));
            });
            bind_denom($root);
        }

                        function bind_denom($root) {
			$root.find(".nozom-denom-row").off("click.nozom_open").on("click.nozom_open", function () {
				if (open_state.count_mode !== 'denoms') return;
                open_state.selected_denom = cd.normalize_denom($(this).attr("data-denom"));
				refresh_open_ui($root);
			});
		}

		function apply_key(key) {
            if (open_state.count_mode === 'direct') {
                direct_key(key);
                return;
            }
            const denom = cd.normalize_denom(open_state.selected_denom);
            if (denom == null) return;
            cd.set_qty(open_state.denoms,denom,cd.apply_qty_key(cd.qty_of(open_state.denoms,denom),key));
        }

                        const d = new frappe.ui.Dialog({
			title: __("Open Period"),
			size: "extra-large",
			static: true,
			fields: [{ fieldname: "html", fieldtype: "HTML" }],
		});
		d.$wrapper.addClass(
			"nozom-pos-centered-dialog nozom-open-period-dialog nozom-close-period-dialog"
		);
		d.$wrapper.find(".modal-footer").hide();
		const $root = d.fields_dict.html.$wrapper;
		$root.html(opening_html());
		d.show();
		nozom_pos.i18n?.apply_direction?.(nozom_pos.i18n.get());

		bind_denom($root);
        $root.find('.nz51-mode-denom').on('click',() => update_open_mode($root,'denoms'));
        $root.find('.nz51-mode-direct').on('click',() => update_open_mode($root,'direct'));
        $root.find('.nz51-direct-input').on('input',function() {
            const v=String($(this).val()).trim();
            if (v === '' || /^\d*(?:\.\d{0,2})?$/.test(v)) {
                open_state.direct_total=v;
                $root.find('.nz51-error').prop('hidden',true);
                refresh_open_ui($root);
            } else $(this).val(open_state.direct_total);
        });
        $root.find('.nz51-decimal').on('click',() => { direct_key('.'); $root.find('.nz51-direct-input').val(open_state.direct_total).trigger('focus'); refresh_open_ui($root); });
        $root.find('.nz51-drawer-btn').on('click', () => {
            frappe.msgprint(opening_label('No supported cash drawer is connected to this station yet.', 'لا يوجد درج كاشير مدعوم ومتصل بهذه المحطة حاليًا.'));
        });
        $root.find(".nozom-close-key").on("click", function () {
            apply_key($(this).attr("data-key"));
            if (open_state.count_mode === 'direct') $root.find('.nz51-direct-input').val(open_state.direct_total).trigger('focus');
            refresh_open_ui($root);
        });
		$(document)
			.off("keydown.nozom_open_period")
			.on("keydown.nozom_open_period", (e) => {
				if (!d.display || open_state.submitting) return;
                if (open_state.count_mode === 'direct' && $(e.target).is('input,textarea,[contenteditable]')) return;
				if (/^\d$/.test(e.key) || e.key === "Backspace" || e.key === "c" || e.key === "C" || e.key === ".") {
					e.preventDefault();
					apply_key(e.key === "c" ? "C" : e.key);
					refresh_open_ui($root);
				}
			});
		d.$wrapper.on("hide.bs.modal", () => $(document).off("keydown.nozom_open_period"));

		$root.find(".nozom-open-btn-cancel").on("click", () => {
			// NOZOM STAGE84: Cancel opening always returns to the NOZOM POS workspace.
			$(document).off("keydown.nozom_open_period");
			d.hide();
			nozom_pos.i18n?.restore_desk_language?.();
			window.location.assign("/desk/nozom-pos");
		});

		$root.find(".nozom-open-btn-submit").on("click", async function () {
			if (open_state.submitting) return;
			if (!is_online()) {
				frappe.msgprint(__("Opening a POS period requires an online connection."));
				return;
			}
			if (!defaults.pos_profile || !defaults.company) {
				frappe.msgprint(__("Company and POS Profile are required."));
				return;
			}
			if (defaults.existing_open) {
				frappe.msgprint(
					__(
						"POS Opening Entry {0} is already open. Close it before opening a new period.",
						[defaults.existing_open.name]
					)
				);
				return;
			}

            if (open_state.count_mode === 'direct' && !valid_direct_opening()) {
                $root.find('.nz51-error').prop('hidden',false);
                $root.find('.nz51-direct-input').trigger('focus');
                return;
            }
            const balance_details = (defaults.payments || []).map((p) => ({
				mode_of_payment: p.mode_of_payment,
				opening_amount: (p.type || "") === "Cash" ? 0 : flt(p.opening_amount),
			}));
			if (!balance_details.length) {
				frappe.show_alert({
					message: __("Please add Mode of payments and opening balance details."),
					indicator: "red",
				});
				return;
			}

			open_state.submitting = true;
			const $btn = $(this);
			$btn.prop("disabled", true).text(__("Opening..."));

			// Preserve POS-only language across session reinit
			const pos_lang = nozom_pos.i18n?.get?.();

			try {
				frappe.dom.freeze(__("Opening period..."));
				const res = await frappe.call({
					method: "nozom_pos.api.closing.submit_opening_entry",
					args: {
						pos_profile: defaults.pos_profile,
						company: defaults.company,
						balance_details,
                        cash_denominations: open_state.count_mode === 'direct' ? [] : cd.payload(open_state.denoms),
                        cash_count_mode: open_state.count_mode === 'direct' ? 'direct' : 'denoms',
                        direct_cash_amount: open_state.count_mode === 'direct' ? open_state.direct_total : null,
						idempotency_key: open_state.idempotency_key,
					},
					freeze: false,
				});
				d.hide();
				try {
					await controller.clear_local_cart?.();
				} catch (e) {
					/* ignore */
				}
				controller.wrapper?.find?.(".point-of-sale-app")?.remove?.();
				await controller.prepare_app_defaults(res.message);
				if (pos_lang) {
					try {
						await nozom_pos.i18n?.apply?.(pos_lang, { refresh_ui: true });
					} catch (e) {
						nozom_pos.i18n?.apply_direction?.(pos_lang);
					}
				}
				// Opening transition / prepare_app_defaults is enough — no success toast
			} catch (e) {
				frappe.msgprint(e.message || __("Could not open POS period."));
				open_state.submitting = false;
				$btn.prop("disabled", false).html(`<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 10V7a4 4 0 0 1 8 0"/><rect x="5" y="10" width="14" height="11" rx="2"/></svg><span>${esc(__("Open Period"))}</span>`);
			} finally {
				frappe.dom.unfreeze();
			}
		});
	}

	return { open, open_period_popup, print_closing };
})();

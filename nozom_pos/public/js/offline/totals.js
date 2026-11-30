frappe.provide("nozom_pos.offline");

/**
 * Local invoice totals without frm.set_value / server round-trips.
 * Stage 26: only permit offline checkout for verified calculation modes.
 * Unsupported tax scenarios must fail before payment confirmation / queueing.
 */
nozom_pos.offline.totals = (() => {
	const SUPPORTED_CHARGE_TYPES = new Set([
		"On Net Total",
		"On Previous Row Amount",
		"On Previous Row Total",
		"Actual",
	]);

	function precision_for(field) {
		try {
			const raw = frappe.meta.get_field_precision?.({ fieldname: field });
			if (raw === null || raw === undefined || raw === "") return 2;
			// Legitimate precision=0 must not become 2.
			return cint(raw);
		} catch (e) {
			return 2;
		}
	}

	function item_has_tax_override(row, taxes = []) {
        if (!row) return false;

        // Explicit Item Tax Templates remain unsupported offline.
        if (cstr(row.item_tax_template || "").trim()) return true;

        let rates = row.item_tax_rate;

        if (rates == null || rates === "") return false;

        if (typeof rates === "string") {
            if (!rates.trim()) return false;
            try {
                rates = JSON.parse(rates);
            } catch (e) {
                return true;
            }
        }

        if (rates === null) return false;

        if (typeof rates !== "object" || Array.isArray(rates)) {
            return true;
        }

        const entries = Object.entries(rates);

        if (!entries.length) return false;

        function numeric_rate(value) {
            if (typeof value !== "number" &&
                typeof value !== "string") return false;

            if (typeof value === "string" &&
                !value.trim()) return false;

            return Number.isFinite(Number(value));
        }

        // Allow only redundant rate maps matching the invoice tax rows.
        for (const [account, rate] of entries) {
            if (!account.trim() || !numeric_rate(rate)) {
                return true;
            }

            const matches = taxes.filter(t =>
                cstr(t.account_head || "") === account
            );

            if (matches.length !== 1) return true;

            const tax = matches[0];

            if (tax.charge_type !== "On Net Total" ||
                cint(tax.included_in_print_rate) ||
                cint(tax.set_by_item_tax_template) ||
                cint(tax.dont_recompute_tax) ||
                !numeric_rate(tax.rate)) {
                return true;
            }

            if (Number(rate) !== Number(tax.rate)) {
                return true;
            }
        }

        return false;
    }

    function has_meaningful_tax_detail(value) {
        if (value == null) return false;

        if (typeof value === "string") {
            const text = value.trim();
            if (!text) return false;

            try {
                return has_meaningful_tax_detail(JSON.parse(text));
            } catch (e) {
                return true;
            }
        }

        if (typeof value === "object") {
            return Object.keys(value).length > 0;
        }

        return Boolean(value);
    }


	function native_inclusive_signature(doc) {
		return JSON.stringify({
			doctype: doc.doctype,
			company: doc.company,
			customer: doc.customer,
			pos_profile: doc.pos_profile,
			currency: doc.currency,
			conversion_rate: doc.conversion_rate,
			taxes_and_charges: doc.taxes_and_charges,
			tax_category: doc.tax_category,
			docstatus: doc.docstatus,
			is_return: doc.is_return,
			is_debit_note: doc.is_debit_note,
			shipping_rule: doc.shipping_rule,
			coupon_code: doc.coupon_code,
			redeem_loyalty_points: doc.redeem_loyalty_points,
			loyalty_amount: doc.loyalty_amount,
			is_cash_or_non_trade_discount:
				doc.is_cash_or_non_trade_discount,
			disable_rounded_total: doc.disable_rounded_total,
			round_row_wise_tax: frappe.flags?.round_row_wise_tax,
			discount_amount: doc.discount_amount,
			additional_discount_percentage:
				doc.additional_discount_percentage,
			apply_discount_on: doc.apply_discount_on,
			total_qty: doc.total_qty,
			total: doc.total,
			base_total: doc.base_total,
			net_total: doc.net_total,
			base_net_total: doc.base_net_total,
			grand_total: doc.grand_total,
			base_grand_total: doc.base_grand_total,
			rounded_total: doc.rounded_total,
			base_rounded_total: doc.base_rounded_total,
			rounding_adjustment: doc.rounding_adjustment,
			base_rounding_adjustment: doc.base_rounding_adjustment,
			total_taxes_and_charges: doc.total_taxes_and_charges,
			base_total_taxes_and_charges:
				doc.base_total_taxes_and_charges,
			items: (doc.items || []).map(row => ({
				item_code: row.item_code,
				qty: row.qty,
				rate: row.rate,
				uom: row.uom,
				conversion_factor: row.conversion_factor,
				stock_qty: row.stock_qty,
				amount: row.amount,
				net_rate: row.net_rate,
				net_amount: row.net_amount,
				base_rate: row.base_rate,
				base_amount: row.base_amount,
				base_net_rate: row.base_net_rate,
				base_net_amount: row.base_net_amount,
				discount_amount: row.discount_amount,
				discount_percentage: row.discount_percentage,
				mapped_additional_discount_amount:
					row.mapped_additional_discount_amount,
				item_tax_rate: row.item_tax_rate,
				item_tax_template: row.item_tax_template
			})),
			taxes: doc.taxes || []
		});
	}

    function tax_mode_assessment(doc) {
		const taxes = doc?.taxes || [];
		const unsupported = [];
		let has_inclusive = false;
		let has_actual = false;
		let has_compound = false;
		let has_item_wise = false;
		let has_item_tax_override = false;
		let has_additional_discount = false;
		let has_multi_currency = false;

		taxes.forEach((t, idx) => {
			const charge = cstr(t.charge_type || "");
			if (charge && !SUPPORTED_CHARGE_TYPES.has(charge)) {
				unsupported.push({
					idx: idx + 1,
					charge_type: charge,
					reason: "unsupported_charge_type",
				});
			}
			if (cint(t.included_in_print_rate)) has_inclusive = true;
			if (charge === "Actual") has_actual = true;
			if (charge === "On Previous Row Amount" || charge === "On Previous Row Total") {
				has_compound = true;
			}
			if (has_meaningful_tax_detail(t.item_wise_tax_detail)) {
                has_item_wise = true;
            }
		});

		(doc?.items || []).forEach((row, idx) => {
			if (item_has_tax_override(row, taxes)) {
				has_item_tax_override = true;
				unsupported.push({
					idx: idx + 1,
					item_code: row.item_code,
					reason: "item_level_tax_override",
				});
			}
		});

		if (
			flt(doc?.additional_discount_percentage) ||
			(doc?.discount_amount != null && flt(doc.discount_amount) !== 0)
		) {
			// Additional discounts are not claimed as supported offline unless parity proven.
			has_additional_discount = true;
			unsupported.push({ reason: "additional_discount" });
		}

		if (flt(doc?.conversion_rate) && flt(doc.conversion_rate) !== 1) {
			has_multi_currency = true;
			unsupported.push({ reason: "multi_currency" });
		}

		// Local engine supports simple exclusive On Net Total only.
		// Inclusive / compound / item-wise / item-tax-template require online ERPNext.
		if (has_inclusive) {
			unsupported.push({ reason: "tax_inclusive_prices" });
		}
		if (has_compound) {
			unsupported.push({ reason: "compound_or_dependent_tax_rows" });
		}
		if (has_item_wise) {
			unsupported.push({ reason: "item_wise_tax_detail" });
		}
		if (has_actual) {
			// Fixed charges are not claimed as supported without parity proof.
			unsupported.push({ reason: "fixed_actual_charges" });
		}

		const verified_native_inclusive =
			has_inclusive &&
			unsupported.length === 1 &&
			unsupported[0].reason === "tax_inclusive_prices" &&
			doc._nozom_native_inclusive_preview === true &&
			typeof doc._nozom_native_inclusive_signature === "string" &&
			doc._nozom_native_inclusive_signature ===
				native_inclusive_signature(doc);

		if (verified_native_inclusive) {
			unsupported.length = 0;
		}

		const supported = unsupported.length === 0;
		return {
			supported,
			unsupported,
			has_inclusive,
			has_actual,
			has_compound,
			has_item_wise,
			has_item_tax_override,
			has_additional_discount,
			has_multi_currency,
			mode: supported
				? (has_inclusive
					? "on_net_total_inclusive_native"
					: "on_net_total_exclusive")
				: "unsupported",
		};
	}

	function assert_offline_tax_supported(doc) {
		const assessment = tax_mode_assessment(doc);
		if (!assessment.supported) {
			const err = new Error(
				__(
					"This tax configuration cannot be calculated offline. Connect to complete the sale."
				)
			);
			err.nozom_reason = "UNSUPPORTED_OFFLINE_TAX_MODE";
			err.assessment = assessment;
			throw err;
		}
		return assessment;
	}


	function is_missing(value) {
		return value === undefined || value === null || value === "";
	}

	const VALID_DISCOUNT_BASIS = new Set(["Grand Total", "Net Total"]);

	/**
	 * Ensure apply_discount_on from DocType metadata when missing.
	 * Preserves an existing valid explicit selection. Never assigns Grand Total
	 * unconditionally over a real Net Total choice.
	 *
	 * Stage 70: when a form / locals registry is involved, write through the
	 * registered locals document — check_mandatory → has_value reads locals,
	 * not a detached frm.doc copy. Bare assignment on a detached object is not
	 * sufficient (that was the Stage 55/58 gap).
	 */
	function ensure_apply_discount_on(doc, frm) {
		if (!doc) return null;
		const current = cstr(doc.apply_discount_on || "").trim();
		let next;
		if (VALID_DISCOUNT_BASIS.has(current)) {
			next = current;
		} else {
			const meta = frappe.meta?.get_docfield?.(doc.doctype, "apply_discount_on", doc.name);
			const from_meta = cstr(meta?.default || "").trim();
			next = VALID_DISCOUNT_BASIS.has(from_meta) ? from_meta : "Grand Total";
		}
		const mi = nozom_pos.offline?.model_integrity;
		if (frm && mi?.set_parent_field) {
			mi.set_parent_field(frm, "apply_discount_on", next);
			return next;
		}
		if (mi?.get_registered && doc.doctype && doc.name) {
			const registered = mi.get_registered(doc.doctype, doc.name);
			if (registered) {
				registered.apply_discount_on = next;
				if (doc !== registered) doc.apply_discount_on = next;
				return next;
			}
		}
		doc.apply_discount_on = next;
		return next;
	}

	function ensure_numeric_zero(doc, field) {
		if (!doc) return;
		if (doc[field] === undefined || doc[field] === null || doc[field] === "") {
			doc[field] = 0;
		}
	}

    // Complete derived financial fields for the supported local calculation.
    // Never change rates, discounts, quantities or payment amounts.
    function complete_financial_fields(frm) {
        const doc = frm?.doc;

        if (!doc || cint(doc.docstatus) !== 0 || cint(doc.is_return)) {
            return false;
        }

		// Always restore the discount basis from metadata when absent — even when
		// the rest of local completion cannot run (mixed-origin / tax mode).
		ensure_apply_discount_on(doc, frm);

        if (!tax_mode_assessment(doc).supported) {
            return false;
        }

        let conversion = Number(doc.conversion_rate);
		if (!Number.isFinite(conversion) || conversion <= 0) {
			doc.conversion_rate = 1;
			conversion = 1;
		}
        if (conversion !== 1) {
            return false;
        }

        const rows = doc.items || [];

        for (const row of rows) {
            if (
                is_missing(row.rate) ||
                is_missing(row.qty) ||
                is_missing(row.amount) ||
                !Number.isFinite(Number(row.rate)) ||
                !Number.isFinite(Number(row.qty)) ||
                !Number.isFinite(Number(row.amount))
            ) {
                return false;
            }
        }

        for (const row of rows) {
			if (is_missing(row.conversion_factor)) {
				row.conversion_factor = 1;
			}
			if (is_missing(row.stock_qty)) {
				row.stock_qty = flt(row.qty) * flt(row.conversion_factor || 1);
			}
			// Fill missing derived fields only — never overwrite legitimate zeros
			// that are already numeric, and never rewrite accepted rates/amounts.
            if (is_missing(row.base_rate)) row.base_rate = Number(row.rate) * conversion;
            if (is_missing(row.base_amount)) row.base_amount = Number(row.amount) * conversion;
            if (is_missing(row.net_rate)) row.net_rate = Number(row.rate);
            if (is_missing(row.net_amount)) row.net_amount = Number(row.amount);
            if (is_missing(row.base_net_rate)) row.base_net_rate = Number(row.net_rate) * conversion;
            if (is_missing(row.base_net_amount)) row.base_net_amount = Number(row.net_amount) * conversion;
        }

		if (is_missing(doc.base_total)) doc.base_total = flt(doc.total) * conversion;
		if (is_missing(doc.base_net_total)) doc.base_net_total = flt(doc.net_total) * conversion;
		if (is_missing(doc.base_grand_total)) doc.base_grand_total = flt(doc.grand_total) * conversion;
        if (is_missing(doc.base_total_taxes_and_charges)) {
			doc.base_total_taxes_and_charges = flt(doc.total_taxes_and_charges) * conversion;
		}
		if (is_missing(doc.base_paid_amount)) {
			doc.base_paid_amount = flt(doc.paid_amount) * conversion;
		}
		if (is_missing(doc.base_change_amount)) {
			doc.base_change_amount = flt(doc.change_amount) * conversion;
		}

		ensure_numeric_zero(doc, "discount_amount");
		ensure_numeric_zero(doc, "additional_discount_percentage");
		ensure_numeric_zero(doc, "rounding_adjustment");
		ensure_numeric_zero(doc, "base_rounding_adjustment");

		(doc.payments || []).forEach((p) => {
			if (!p) return;
			if (is_missing(p.base_amount) && !is_missing(p.amount)) {
				p.base_amount = flt(p.amount) * conversion;
			}
		});

        return true;
    }

	/**
	 * Central financial preparation boundary before mandatory validation /
	 * serialization. Safe to call multiple times (including after awaited hooks).
	 *
	 * Stage 70: re-attach frm.doc onto the native locals registry first so
	 * has_value / get_doc / serialization all observe the same authoritative sale.
	 */
    function prepare_for_online_save(frm) {
		const mi = nozom_pos.offline?.model_integrity;
		if (mi?.ensure_canonical_frm_doc && frm?.doc) {
			mi.ensure_canonical_frm_doc(frm);
		}
        const doc = frm?.doc;

        if (!doc || cint(doc.docstatus) !== 0 || cint(doc.is_return)) {
            return true;
        }

		ensure_apply_discount_on(doc, frm);

		const item_needs = (row) =>
			is_missing(row.base_rate) ||
			is_missing(row.base_amount) ||
			is_missing(row.net_rate) ||
			is_missing(row.net_amount) ||
			is_missing(row.base_net_rate) ||
			is_missing(row.base_net_amount) ||
			is_missing(row.conversion_factor) ||
			is_missing(row.stock_qty);

		const header_needs =
			is_missing(doc.apply_discount_on) ||
			is_missing(doc.conversion_rate) ||
			is_missing(doc.base_total) ||
			is_missing(doc.base_net_total) ||
			is_missing(doc.base_grand_total) ||
			is_missing(doc.base_total_taxes_and_charges) ||
			is_missing(doc.base_paid_amount) ||
			is_missing(doc.base_change_amount);

        const needs_completion =
			header_needs || (doc.items || []).some(item_needs);

        if (!needs_completion) {
			ensure_numeric_zero(doc, "discount_amount");
			ensure_numeric_zero(doc, "additional_discount_percentage");
			ensure_numeric_zero(doc, "rounding_adjustment");
			ensure_numeric_zero(doc, "base_rounding_adjustment");
			return true;
		}

        if (!complete_financial_fields(frm)) {
			// Discount basis was still applied above. If other derived fields
			// remain incomplete for unsupported modes, surface a clear error
			// rather than suppressing mandatory validation.
			if (is_missing(doc.apply_discount_on)) {
				ensure_apply_discount_on(doc, frm);
			}
			const assessment = tax_mode_assessment(doc);
			if (!assessment.supported) {
				throw new Error(__(
					"This tax configuration cannot be calculated offline. Connect to complete the sale."
				));
			}
            throw new Error(__(
                "Invoice financial fields require online recalculation before saving."
            ));
        }

        return true;
    }


	/**
	 * Stage 35: isolated native inclusive calculation.
	 * Candidate only: does not mutate the cashier document,
	 * submit a sale, or relax the offline queue guard.
	 */
	function calculate_native_inclusive(frm) {
		if (!frm?.doc) {
			throw new Error("Invoice document unavailable");
		}

		const source = frm.doc;
		const assessment = tax_mode_assessment(source);

		const eligible =
			cint(source.docstatus) === 0 &&
			!cint(source.is_return) &&
			!cint(source.is_debit_note) &&
			Number(source.conversion_rate) === 1 &&
			assessment.has_inclusive &&
			assessment.unsupported.every(
				x => x.reason === "tax_inclusive_prices"
			) &&
			(source.taxes || []).length === 1 &&
			(source.items || []).length > 0 &&
			!source.shipping_rule &&
			!cint(source.is_cash_or_non_trade_discount) &&
			!cint(source.redeem_loyalty_points) &&
			!flt(source.loyalty_amount) &&
			!source.coupon_code;

		if (!eligible) {
			throw new Error("Unsupported native inclusive configuration");
		}

		const tax = source.taxes[0];

		if (
			tax.charge_type !== "On Net Total" ||
			!cint(tax.included_in_print_rate) ||
			!Number.isFinite(Number(tax.rate)) ||
			Number(tax.rate) < 0 ||
			cint(tax.dont_recompute_tax) ||
			cint(tax.set_by_item_tax_template) ||
			tax.add_deduct_tax === "Deduct" ||
			tax.category === "Valuation"
		) {
			throw new Error("Unsupported inclusive tax row");
		}

		if (!(source.items || []).every(row =>
			row.item_code &&
			Number.isFinite(Number(row.qty)) &&
			Number(row.qty) > 0 &&
			row.rate !== null &&
			row.rate !== undefined &&
			row.rate !== "" &&
			Number.isFinite(Number(row.rate)) &&
			Number(row.rate) >= 0 &&
			!flt(row.mapped_additional_discount_amount)
		)) {
			throw new Error("Invalid inclusive item data");
		}

		const proto = erpnext.taxes_and_totals?.prototype;

		if (typeof proto?.calculate_discounted_totals !== "function") {
			throw new Error("Native calculator unavailable");
		}

		if (frappe.flags?.round_row_wise_tax == null) {
			throw new Error("Tax rounding policy unavailable");
		}

		const company_currency =
			typeof frm.cscript?.get_company_currency === "function"
				? frm.cscript.get_company_currency()
				: erpnext.get_company_currency?.(source.company);

		if (!company_currency || company_currency !== source.currency) {
			throw new Error("Company currency context unavailable");
		}

		const doc = JSON.parse(JSON.stringify(source));

		erpnext.PointOfSale.apply_rounding_preference?.(doc);

		const calc = Object.create(proto);

		calc.get_company_currency = () => company_currency;

		calc.frm = {
			doc,
			_items: doc.items,
			set_value() {
				throw new Error("Unexpected native form mutation");
			},
			refresh_fields() {}
		};

		calc.calculate_discounted_totals();

		erpnext.PointOfSale.apply_rounding_preference?.(doc);

		for (const field of [
			"total_qty",
			"total",
			"net_total",
			"base_total",
			"base_net_total",
			"grand_total",
			"base_grand_total",
			"total_taxes_and_charges"
		]) {
			if (
				doc[field] === null ||
				doc[field] === undefined ||
				doc[field] === "" ||
				!Number.isFinite(Number(doc[field]))
			) {
				throw new Error("Invalid native result: " + field);
			}
		}

		return doc;
	}


	/**
	 * Apply only calculated financial fields.
	 * Preserve original document and child-row identity.
	 */
	function apply_native_inclusive_result(frm, calculated) {
		const doc = frm.doc;

		if (
			doc.items.length !== calculated.items.length ||
			doc.taxes.length !== calculated.taxes.length
		) {
			throw new Error("Native calculation row mismatch");
		}

		const header_fields = [
			"total_qty",
			"total",
			"base_total",
			"net_total",
			"base_net_total",
			"grand_total",
			"base_grand_total",
			"total_taxes_and_charges",
			"base_total_taxes_and_charges",
			"rounded_total",
			"base_rounded_total",
			"rounding_adjustment",
			"base_rounding_adjustment"
		];

		const item_fields = [
			"amount",
			"base_amount",
			"base_rate",
			"net_rate",
			"net_amount",
			"base_net_rate",
			"base_net_amount",
			"item_tax_amount"
		];

		const tax_fields = [
			"tax_amount",
			"base_tax_amount",
			"tax_amount_after_discount_amount",
			"base_tax_amount_after_discount_amount",
			"total",
			"base_total",
			"net_amount",
			"base_net_amount",
			"item_wise_tax_detail"
		];

		const transfer = (target, source, fields) => {
			for (const field of fields) {
				if (source[field] !== undefined) {
					target[field] = source[field];
				}
			}
		};

		for (let i = 0; i < doc.items.length; i++) {
			const row = doc.items[i];
			const computed = calculated.items[i];

			if (
				row.item_code !== computed.item_code ||
				Number(row.qty) !== Number(computed.qty) ||
				Number(row.rate) !== Number(computed.rate)
			) {
				throw new Error("Native calculation changed sale inputs");
			}
		}

		transfer(doc, calculated, header_fields);

		doc.items.forEach((row, i) => {
			transfer(row, calculated.items[i], item_fields);
			row.stock_qty =
				flt(row.qty) * (flt(row.conversion_factor) || 1);
		});

		doc.taxes.forEach((row, i) => {
			transfer(row, calculated.taxes[i], tax_fields);
		});

		const due = erpnext.PointOfSale.get_invoice_total(doc);

		doc.outstanding_amount = flt(
			Math.max(
				due - flt(doc.paid_amount) + flt(doc.change_amount),
				0
			),
			precision_for("grand_total")
		);

		ensure_apply_discount_on(doc, frm);

		return doc;
	}

	function recalculate(frm) {
		if (!frm?.doc) return;
		const doc = frm.doc;
		const p = precision_for("grand_total");

		// Do not invent totals for unsupported modes — leave server/online path.
		const assessment = tax_mode_assessment(doc);

		if (
			assessment.has_inclusive &&
			assessment.unsupported.every(
				x => x.reason === "tax_inclusive_prices"
			) &&
			(doc.items || []).length
		) {
			try {
				const calculated = calculate_native_inclusive(frm);
				apply_native_inclusive_result(frm, calculated);

				doc._nozom_native_inclusive_preview = true;

				doc._nozom_native_inclusive_signature =
					native_inclusive_signature(doc);

				const verified = tax_mode_assessment(doc);

				doc._nozom_offline_tax_supported = verified.supported;
				doc._nozom_offline_tax_assessment = verified;

				return {
					...verified,
					native_preview: true
				};
			} catch (err) {
				doc._nozom_native_inclusive_preview = false;
				delete doc._nozom_native_inclusive_signature;
				doc._nozom_offline_tax_supported = false;
				throw err;
			}
		}

		if (!assessment.supported) {
			doc._nozom_offline_tax_supported = false;
			doc._nozom_offline_tax_assessment = assessment;
			return assessment;
		}
		doc._nozom_offline_tax_supported = true;

		let net = 0;
		(doc.items || []).forEach((row) => {
			const qty = flt(row.qty);
			const rate = flt(row.rate);
			row.amount = flt(qty * rate, p);
			row.stock_qty = flt(qty * (flt(row.conversion_factor) || 1));
			net += flt(row.amount);
		});

		doc.net_total = flt(net, p);
		doc.total = flt(net, p);
		doc.base_net_total = flt(net * (flt(doc.conversion_rate) || 1), p);

		let discount = 0;
		if (flt(doc.additional_discount_percentage)) {
			discount = flt((net * flt(doc.additional_discount_percentage)) / 100, p);
			doc.discount_amount = discount;
		} else {
			discount = flt(doc.discount_amount, p);
		}

		const taxable = flt(net - discount, p);
		let tax_total = 0;
		let running_total = taxable;
		(doc.taxes || []).forEach((t, idx) => {
			const charge = cstr(t.charge_type || "On Net Total");
			const rate = flt(t.rate);
			let amt = 0;
			if (charge === "Actual") {
				amt = flt(t.tax_amount_after_discount_amount || t.tax_amount, p);
			} else if (charge === "On Net Total") {
				amt = flt((taxable * rate) / 100, p);
			} else if (charge === "On Previous Row Amount" && idx > 0) {
				amt = flt((flt(doc.taxes[idx - 1].tax_amount) * rate) / 100, p);
			} else if (charge === "On Previous Row Total" && idx > 0) {
				amt = flt((running_total * rate) / 100, p);
			} else if (rate) {
				// Fail closed — should have been blocked by assessment.
				amt = 0;
			} else {
				amt = flt(t.tax_amount_after_discount_amount || t.tax_amount, p);
			}
			t.tax_amount = amt;
			t.base_tax_amount = amt;
			t.tax_amount_after_discount_amount = amt;
			t.base_tax_amount_after_discount_amount = amt;
			tax_total += amt;
			running_total = flt(running_total + amt, p);
		});

		doc.total_taxes_and_charges = flt(tax_total, p);
		const grand = flt(taxable + tax_total, p);
		doc.grand_total = grand;
		doc.base_grand_total = flt(grand * (flt(doc.conversion_rate) || 1), p);

		// Match ERPNext TaxesAndTotals: disabled rounding zeros rounded_total.
		if (cint(doc.disable_rounded_total)) {
			doc.rounded_total = 0;
			doc.base_rounded_total = 0;
			doc.rounding_adjustment = 0;
			doc.base_rounding_adjustment = 0;
		} else {
			doc.rounded_total = flt(Math.round(grand), p);
			doc.base_rounded_total = flt(Math.round(doc.base_grand_total), p);
			doc.rounding_adjustment = flt(doc.rounded_total - grand, p);
			doc.base_rounding_adjustment = flt(doc.base_rounded_total - doc.base_grand_total, p);
		}

		const paid = flt(doc.paid_amount);
		const total_due = erpnext.PointOfSale?.get_invoice_total
			? erpnext.PointOfSale.get_invoice_total(doc)
			: flt(doc.rounded_total) || grand;
		if (cint(doc.is_return)) {
			doc.outstanding_amount = flt(total_due - paid, p);
		} else {
			doc.outstanding_amount = flt(Math.max(total_due - paid + flt(doc.change_amount), 0), p);
		}

        complete_financial_fields(frm);
        return assessment;
    }

    function active_payment_rows(doc, modes) {
		const refund = cint(doc?.is_return) === 1;
		return (modes || []).filter((row) => {
			const amount = flt(row.amount);
			return refund ? amount < -0.0000001 : amount > 0.0000001;
		});
	}

	function apply_payments_local(frm, modes, { precision, change } = {}) {
		const doc = frm.doc;
		const p = precision != null ? precision : 2;
		const refund = cint(doc.is_return) === 1;

		const active = active_payment_rows(doc, modes);

		// Unpaid / credit — clear payment rows; do not invent Cash = 0.
		if (!active.length) {
			doc.payments = [];
			doc.paid_amount = 0;
			doc.base_paid_amount = 0;
			doc.change_amount = 0;
			doc.base_change_amount = 0;
			const total_due = erpnext.PointOfSale?.get_invoice_total
				? erpnext.PointOfSale.get_invoice_total(doc)
				: flt(doc.rounded_total) || flt(doc.grand_total);
			doc.outstanding_amount = flt(total_due, p);
			return {
				tendered: 0,
				change: 0,
				outstanding: doc.outstanding_amount,
				total: total_due,
			};
		}

		// Paid / partial / refund — keep signed non-zero rows and their accounts.
		const existing_by_mode = {};
		(doc.payments || []).forEach((x) => {
			if (x.mode_of_payment) existing_by_mode[x.mode_of_payment] = x;
		});

		doc.payments = [];
		let tendered = 0;
		active.forEach((row, idx) => {
			const prev = existing_by_mode[row.mode_of_payment] || {};
			const account = cstr(row.account || prev.account || "").trim();
			const amount = flt(row.amount, p);
			doc.payments.push({
				doctype: "Sales Invoice Payment",
				mode_of_payment: row.mode_of_payment,
				account,
				type: row.type || prev.type || "",
				default: cint(row.default ?? prev.default),
				amount,
				base_amount: flt(amount * (flt(doc.conversion_rate) || 1), p),
				idx: idx + 1,
			});
			tendered += amount;
		});
		tendered = flt(tendered, p);

		doc.paid_amount = tendered;
		doc.base_paid_amount = flt(tendered * (flt(doc.conversion_rate) || 1), p);
		doc.change_amount = refund ? 0 : flt(change || 0, p);
		doc.base_change_amount = flt(doc.change_amount * (flt(doc.conversion_rate) || 1), p);

		const total_due = erpnext.PointOfSale?.get_invoice_total
			? erpnext.PointOfSale.get_invoice_total(doc)
			: flt(doc.rounded_total) || flt(doc.grand_total);
		doc.outstanding_amount = refund
			? flt(total_due - tendered, p)
			: flt(Math.max(total_due - tendered + flt(doc.change_amount), 0), p);

		return {
			tendered,
			change: doc.change_amount,
			outstanding: doc.outstanding_amount,
			total: total_due,
		};
	}

	return {
        recalculate,
		calculate_native_inclusive,
        complete_financial_fields,
        prepare_for_online_save,
		ensure_apply_discount_on,
        apply_payments_local,
		tax_mode_assessment,
		assert_offline_tax_supported,
		is_missing,
	};
})();

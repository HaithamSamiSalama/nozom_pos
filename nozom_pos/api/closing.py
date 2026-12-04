# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""NOZOM POS Close Period helpers.

Wraps ERPNext POS Closing Entry / Opening Entry logic.

Critical lifecycle (matches Desk form):
  1. insert Closing Entry (draft) and commit
  2. submit (triggers consolidate_pos_invoices)
  3. on consolidate failure, Closing Entry still exists so Failed status/comment works

Doing insert+submit in one uncommitted transaction caused:
  consolidate failure → frappe.db.rollback() → Closing Entry gone →
  set_status("Failed") → Comment.reference_name link fails with
  "Could not find Reference Name: POS-CLO-…"
"""

from __future__ import annotations

import json
import re
from decimal import Decimal, InvalidOperation

import frappe
from frappe import _
from frappe.utils import cint, flt, get_datetime, now_datetime
from frappe.utils.file_lock import LockTimeoutError
from frappe.utils.synchronization import filelock

from erpnext.accounts.doctype.pos_closing_entry.pos_closing_entry import (
	get_invoices,
	get_payments,
	get_taxes,
)

DENOMS = [1000, 500, 200, 100, 50, 20, 10, 5, 1, 0.5]

# One close attempt per opening. Held only for insert/submit, not for background merge.
_CLOSE_LOCK_TIMEOUT = 90


def _closing_result_dict(closing, opening, payment_rows, denom_rows, denom_total):
	cash_diff = sum(flt(r["difference"]) for r in payment_rows if r.get("type") == "Cash")
	return _with_closing_flags(
		{
			"name": closing.name,
			"closing_entry": closing.name,
			"status": closing.status,
			"docstatus": closing.docstatus,
			"pos_opening_entry": opening.name,
			"opening_entry": opening.name,
			"pos_profile": closing.pos_profile,
			"company": closing.company,
			"user": closing.user,
			"period_start_date": closing.period_start_date,
			"period_end_date": closing.period_end_date,
			"grand_total": flt(closing.grand_total),
			"net_total": flt(closing.net_total),
			"total_quantity": flt(closing.total_quantity),
			"payments": payment_rows,
			"cash_difference": cash_diff,
			"cash_denominations": denom_rows,
			"actual_cash": denom_total,
			"error_message": closing.error_message,
		},
		closing,
	)


def _mop_types(modes: list[str]) -> dict[str, str]:
	if not modes:
		return {}
	rows = frappe.get_all(
		"Mode of Payment",
		filters={"name": ["in", modes]},
		fields=["name", "type"],
	)
	return {r.name: r.type or "General" for r in rows}


def cint_is_return(row) -> bool:
	return bool(cint(row.get("is_return") or 0))


def _invoice_payment_stats(invoice_names: list[str]) -> dict:
	stats = {"invoice_count": 0, "paid": 0, "partially_paid": 0, "unpaid": 0, "returns": 0}
	if not invoice_names:
		return stats

	for doctype in ("POS Invoice", "Sales Invoice"):
		rows = frappe.get_all(
			doctype,
			filters={"name": ["in", invoice_names]},
			fields=[
				"name",
				"grand_total",
				"rounded_total",
				"paid_amount",
				"outstanding_amount",
				"is_return",
			],
		)
		for r in rows:
			stats["invoice_count"] += 1
			if cint_is_return(r):
				stats["returns"] += 1
			outstanding = flt(r.outstanding_amount)
			paid = flt(r.paid_amount)
			total = flt(r.rounded_total) or flt(r.grand_total)
			if outstanding <= 0.0001 and paid + 0.0001 >= abs(total):
				stats["paid"] += 1
			elif paid <= 0.0001:
				stats["unpaid"] += 1
			else:
				stats["partially_paid"] += 1
	return stats


def _build_payment_rows(opening, invoice_payments: list) -> list[dict]:
	pay_map: dict[str, dict] = {}

	for d in opening.balance_details or []:
		mode = d.mode_of_payment
		if not mode:
			continue
		opening_amt = flt(d.opening_amount)
		pay_map[mode] = {
			"mode_of_payment": mode,
			"opening_amount": opening_amt,
			"expected_amount": opening_amt,
			"closing_amount": opening_amt,
			"difference": 0.0,
			"sales_amount": 0.0,
		}

	for p in invoice_payments or []:
		mode = p.get("mode_of_payment")
		if not mode:
			continue
		amt = flt(p.get("amount"))
		if mode in pay_map:
			pay_map[mode]["expected_amount"] = flt(pay_map[mode]["expected_amount"]) + amt
			pay_map[mode]["sales_amount"] = flt(pay_map[mode].get("sales_amount")) + amt
			pay_map[mode]["closing_amount"] = flt(pay_map[mode]["expected_amount"])
		else:
			pay_map[mode] = {
				"mode_of_payment": mode,
				"opening_amount": 0.0,
				"expected_amount": amt,
				"closing_amount": amt,
				"difference": 0.0,
				"sales_amount": amt,
			}

	types = _mop_types(list(pay_map.keys()))
	rows = []
	for mode, row in pay_map.items():
		row["type"] = types.get(mode, "General")
		row["difference"] = flt(row["closing_amount"]) - flt(row["expected_amount"])
		rows.append(row)
	return rows


# NOZOM STAGE09M — Display-only payment breakdown.
def _payment_display_breakdown(invoices, payment_rows):
	from decimal import Decimal

	def amount(value):
		result = Decimal(str(value or 0))
		if not result.is_finite():
			raise ValueError("Invalid payment amount")
		return result

	try:
		sales_invoices = [
			d for d in invoices
			if not cint(d.get("is_return") or 0)
		]
		return_invoices = [
			d for d in invoices
			if cint(d.get("is_return") or 0)
		]

		sales_map = {}
		refund_map = {}

		for p in get_payments(sales_invoices) if sales_invoices else []:
			mode = p.get("mode_of_payment")
			value = amount(p.get("amount"))

			if not mode or value < 0:
				return {"available": False, "rows": []}

			sales_map[mode] = sales_map.get(mode, Decimal(0)) + value

		for p in get_payments(return_invoices) if return_invoices else []:
			mode = p.get("mode_of_payment")
			value = amount(p.get("amount"))

			if not mode or value > 0:
				return {"available": False, "rows": []}

			refund_map[mode] = refund_map.get(mode, Decimal(0)) - value

		known_modes = {
			r["mode_of_payment"] for r in payment_rows
		}

		if not (set(sales_map) | set(refund_map)).issubset(known_modes):
			return {"available": False, "rows": []}

		result = []

		for row in payment_rows:
			mode = row["mode_of_payment"]
			sales = sales_map.get(mode, Decimal(0))
			refunds = refund_map.get(mode, Decimal(0))
			native = amount(row.get("sales_amount"))

			# Never change the native financial totals.
			if abs(sales - refunds - native) > Decimal("0.000001"):
				return {"available": False, "rows": []}

			result.append({
				"mode_of_payment": mode,
				"sales_receipts": float(sales),
				"refund_amount": float(refunds),
				"net_amount": float(native),
			})

		return {
			"available": True,
			"rows": result,
			"sales_total": sum(r["sales_receipts"] for r in result),
			"refund_total": sum(r["refund_amount"] for r in result),
		}

	except (ValueError, ArithmeticError, TypeError):
		return {"available": False, "rows": []}




def _sales_summary(invoices: list) -> dict:
	gross = 0.0
	returns = 0.0
	net_total = 0.0
	grand_total = 0.0
	taxes = 0.0
	qty = 0.0
	discount = 0.0
	# NOZOM STAGE09J
	sales_detail = dict(count=0, gross=0.0, discount=0.0,
		net=0.0, taxes=0.0, total=0.0)
	returns_detail = dict(sales_detail)

	names = [d.get("name") for d in invoices if d.get("name")]
	extra = {}
	if names:
		for doctype in ("POS Invoice", "Sales Invoice"):
			for r in frappe.get_all(
				doctype,
				filters={"name": ["in", names]},
				fields=["name", "discount_amount"],
			):
				extra[r.name] = r

	for d in invoices:
		gt = flt(d.get("grand_total"))
		nt = flt(d.get("net_total"))
		tq = flt(d.get("total_qty"))
		tt = flt(d.get("total_taxes_and_charges"))
		is_ret = bool(cint(d.get("is_return") or 0))
		grand_total += gt
		net_total += nt
		qty += tq
		taxes += tt
		if is_ret:
			returns += abs(gt)
		else:
			gross += gt
		ex = extra.get(d.get("name"))
		if ex:
			discount += flt(ex.discount_amount)

		detail = returns_detail if is_ret else sales_detail
		detail["count"] += 1
		detail["gross"] += gt
		detail["discount"] += flt(ex.discount_amount) if ex else 0.0
		detail["net"] += nt
		detail["taxes"] += tt
		detail["total"] += gt

	paid_amount = 0.0
	outstanding = 0.0
	if names:
		for doctype in ("POS Invoice", "Sales Invoice"):
			for r in frappe.get_all(
				doctype,
				filters={"name": ["in", names]},
				fields=["paid_amount", "outstanding_amount"],
			):
				paid_amount += flt(r.paid_amount)
				outstanding += flt(r.outstanding_amount)

	return {
		"gross_sales": gross,
		"returns": returns,
		"discount": discount,
		"net_sales": net_total,
		"taxes": taxes,
		"grand_total": grand_total,
		"total_quantity": qty,
		"paid": paid_amount,
		"outstanding": outstanding,
		"sales_detail": sales_detail,
		"returns_detail": {
			k: abs(v) for k, v in returns_detail.items()
		},
	}


def _fetch_pos_invoice_row(name: str) -> dict | None:
	row = frappe.db.get_value(
		"POS Invoice",
		name,
		[
			"name",
			"customer",
			"posting_date",
			"posting_time",
			"grand_total",
			"net_total",
			"total_qty",
			"total_taxes_and_charges",
			"change_amount",
			"account_for_change_amount",
			"is_return",
			"return_against",
			"status",
			"docstatus",
			"consolidated_invoice",
		],
		as_dict=True,
	)
	if not row or cint(row.docstatus) != 1:
		return None
	if row.get("consolidated_invoice") or row.get("status") == "Consolidated":
		return None
	row["doctype"] = "POS Invoice"
	return row


def _expand_return_against(invoices: list) -> list:
	"""ERPNext requires original invoice of a return to be consolidated with/before it."""
	by_name = {d.name: d for d in invoices}
	changed = True
	while changed:
		changed = False
		for inv in list(by_name.values()):
			if not cint(inv.get("is_return")) or not inv.get("return_against"):
				continue
			ra = inv.return_against
			if ra in by_name:
				continue
			fetched = _fetch_pos_invoice_row(ra)
			if not fetched:
				# Already consolidated (or missing) — merge log allows that case
				continue
			by_name[ra] = fetched
			changed = True
	return list(by_name.values())


def _denom_key(value) -> float:
	"""Map a raw denomination to a canonical DENOMS value (supports 0.50)."""
	n = flt(value)
	for d in DENOMS:
		if abs(n - flt(d)) < 0.0001:
			return d
	return n


def _coerce_denom_list(raw) -> tuple[list, bool]:
	"""Normalize denomination payload shapes from new/legacy clients.

	Returns (list_of_row_dicts, payload_was_provided).

	Accepts:
	- None / "" / [] → ([], False)  legacy / not sent
	- JSON string of list or {denominations:[...]}
	- list of {denomination, qty, amount}
	- dict wrapper {denominations:[...], total:...}
	"""
	if raw is None or raw == "" or raw == []:
		return [], False

	if isinstance(raw, str):
		try:
			raw = json.loads(raw)
		except Exception:
			return [], False

	if isinstance(raw, dict):
		# New/legacy wrapper: {"denominations": [...], "total": n}
		inner = raw.get("denominations")
		if inner is None:
			inner = raw.get("cash_denominations")
		if inner is None:
			# Single-row mistake or unexpected dict — treat as no usable input
			return [], False
		raw = inner

	if not isinstance(raw, (list, tuple)):
		return [], False

	rows = []
	for r in raw:
		if r is None or r == "":
			continue
		if isinstance(r, dict):
			rows.append(r)
		# ignore non-dict rows (legacy garbage) rather than crashing
	return rows, True


def _normalize_denoms(raw) -> tuple[list[dict], float, bool]:
	"""Return (canonical_rows, total, has_input).

	has_input=False means the client/server did not provide a denomination payload
	(legacy opening / mixed-version / preview). Callers must NOT overwrite cash
	closing amounts from a zeroed synthetic breakdown in that case.
	"""
	items, provided = _coerce_denom_list(raw)
	if not provided:
		return [], 0.0, False

	by_denom = {}
	for r in items:
		try:
			key = _denom_key(r.get("denomination"))
			by_denom[key] = cint(r.get("qty"))
		except Exception:
			continue

	rows = []
	total = 0.0
	for d in DENOMS:
		qty = cint(by_denom.get(d) or 0)
		if qty < 0:
			frappe.throw(_("Cash count quantity cannot be negative."))
		amount = flt(flt(d) * qty, 2)
		total = flt(total + amount, 2)
		rows.append({"denomination": d, "qty": qty, "amount": amount})
	return rows, total, True


def _opening_cash_total(opening) -> float:
	"""Authoritative Opening Cash from standard ERPNext balance_details (Cash MOPs)."""
	modes = [d.mode_of_payment for d in (opening.balance_details or []) if d.mode_of_payment]
	types = _mop_types(modes)
	total = 0.0
	for d in opening.balance_details or []:
		mode = d.mode_of_payment
		if not mode:
			continue
		if types.get(mode) == "Cash":
			total = flt(total + flt(d.opening_amount), 2)
	return total


def _payment_opening_balances(opening) -> list[dict]:
	modes = [d.mode_of_payment for d in (opening.balance_details or []) if d.mode_of_payment]
	types = _mop_types(modes)
	rows = []
	for d in opening.balance_details or []:
		mode = d.mode_of_payment
		if not mode:
			continue
		rows.append(
			{
				"mode_of_payment": mode,
				"opening_amount": flt(d.opening_amount),
				"type": types.get(mode, "General"),
			}
		)
	return rows


def _read_opening_denominations(opening) -> dict:
	"""Optional NOZOM opening cash breakdown. Missing = legacy, not an error."""
	empty = {
		"available": False,
		"denominations": [],
		"total": None,
		"message": _("Opening denomination details unavailable"),
	}
	try:
		if not frappe.get_meta("POS Opening Entry").has_field("nozom_cash_denomination_json"):
			return empty
	except Exception:
		return empty

	raw = getattr(opening, "nozom_cash_denomination_json", None) or ""
	if not str(raw).strip():
		return empty

	try:
		parsed = json.loads(raw) if isinstance(raw, str) else raw
	except Exception:
		return empty

	if not isinstance(parsed, dict):
		return empty

	dens = parsed.get("denominations") or []
	total = parsed.get("total")
	if total is None and dens:
		total = sum(flt(r.get("amount") or flt(r.get("denomination")) * cint(r.get("qty"))) for r in dens if isinstance(r, dict))
	total = flt(total) if total is not None else None

	# Treat empty/zero-only stored payload without rows as unavailable
	if not dens and (total is None or (abs(flt(total)) < 0.0000001 and parsed.get("count_mode") != "direct")):
		return empty

	return {
		"available": True,
		"denominations": dens if isinstance(dens, list) else [],
		"total": total,
		"message": "",
	}


def normalize_opening_session(opening) -> dict:
	"""Canonical opening session shape for Close Period (legacy- and current-safe).

	Legacy Opening Entries (pre-denomination UI / Desk-created) only have standard
	ERPNext balance_details. New sessions may also store NOZOM denomination JSON.
	"""
	if isinstance(opening, str):
		opening = frappe.get_doc("POS Opening Entry", opening)

	opening_cash = _opening_cash_total(opening)
	denoms = _read_opening_denominations(opening)

	return {
		"opening_entry": opening.name,
		"cashier": opening.user,
		"profile": opening.pos_profile,
		"company": opening.company,
		"opening_time": opening.period_start_date,
		"posting_date": opening.posting_date,
		"status": opening.status,
		"opening_cash_total": opening_cash,
		"payment_opening_balances": _payment_opening_balances(opening),
		"denominations_available": bool(denoms.get("available")),
		"denominations": denoms.get("denominations") or [],
		"opening_denomination_total": denoms.get("total"),
		"opening_denomination_message": denoms.get("message") or "",
	}


def _prepare_closing_doc(
	opening_name: str,
	closing_amounts: dict | None = None,
	period_end=None,
	cash_denominations=None,
):
	opening = frappe.get_doc("POS Opening Entry", opening_name)
	if opening.docstatus != 1 or opening.status != "Open":
		frappe.throw(_("Selected POS Opening Entry should be open."), title=_("Invalid Opening Entry"))


	period_end = get_datetime(period_end) if period_end else now_datetime()
	data = get_invoices(
		opening.period_start_date,
		period_end,
		opening.pos_profile,
		opening.user,
	)

	invoices = _expand_return_against(list(data.get("invoices") or []))
	# Recompute payments/taxes after expanding return originals
	payments = get_payments(invoices)
	taxes_data = get_taxes(invoices)

	closing = frappe.new_doc("POS Closing Entry")
	closing.pos_opening_entry = opening.name
	closing.period_start_date = opening.period_start_date
	closing.period_end_date = period_end
	closing.pos_profile = opening.pos_profile
	closing.user = opening.user
	closing.company = opening.company
	closing.posting_date = frappe.utils.nowdate()
	closing.posting_time = frappe.utils.nowtime()
	closing.grand_total = 0
	closing.net_total = 0
	closing.total_quantity = 0
	closing.total_taxes_and_charges = 0

	pos_invoices = []
	sales_invoices = []
	for d in invoices:
		invoice_data = {
			"posting_date": d.get("posting_date") if isinstance(d, dict) else d.posting_date,
			"grand_total": d.get("grand_total") if isinstance(d, dict) else d.grand_total,
			"customer": d.get("customer") if isinstance(d, dict) else d.customer,
			"is_return": d.get("is_return") if isinstance(d, dict) else d.is_return,
			"return_against": d.get("return_against") if isinstance(d, dict) else d.return_against,
		}
		doctype = d.get("doctype") if isinstance(d, dict) else d.doctype
		name = d.get("name") if isinstance(d, dict) else d.name
		if doctype == "POS Invoice":
			invoice_data["pos_invoice"] = name
			pos_invoices.append(invoice_data)
		else:
			invoice_data["sales_invoice"] = name
			sales_invoices.append(invoice_data)

		closing.grand_total += flt(invoice_data["grand_total"])
		net = d.get("net_total") if isinstance(d, dict) else d.net_total
		qty = d.get("total_qty") if isinstance(d, dict) else d.total_qty
		tax = d.get("total_taxes_and_charges") if isinstance(d, dict) else d.total_taxes_and_charges
		closing.net_total += flt(net)
		closing.total_quantity += flt(qty)
		closing.total_taxes_and_charges += flt(tax)

	payment_rows = _build_payment_rows(opening, payments)

	# Shared server-derived monetary normalization.
	# Runs before independently supplied cashier counts.
	from nozom_pos.api.period_money_precision import normalize_payment_rows
	currency_precision = int(
		frappe.db.get_default("currency_precision") or 2
	)
	payment_rows = normalize_payment_rows(
		payment_rows, precision=currency_precision
	)

	closing_amounts = dict(closing_amounts or {})

	# Apply cash actual from denomination count ONLY when a real payload was provided.
	# Legacy / mixed-version clients that omit cash_denominations must keep
	# payment_reconciliation closing amounts (or expected) untouched.
	denom_rows, denom_total, has_denom_input = _normalize_denoms(cash_denominations)
	cash_modes = [r["mode_of_payment"] for r in payment_rows if r.get("type") == "Cash"]
	if has_denom_input:
		if not cash_modes and denom_total > 0:
			frappe.throw(_(
				"No Cash payment mode is configured for this POS Profile. "
				"Set the cash drawer Mode of Payment type to Cash."
			))
		if len(cash_modes) > 1:
			frappe.throw(_(
				"Multiple Cash payment modes are configured. "
				"Configure one cash drawer payment mode before closing the POS period."
			))

	if has_denom_input and cash_modes:
		primary = cash_modes[0]
		# Prefer explicit reconciliation for primary if present; else use counted total
		if primary not in closing_amounts:
			closing_amounts[primary] = denom_total
		else:
			# New UI sends both — denomination total is the cashier cash count source of truth
			closing_amounts[primary] = denom_total
		for extra in cash_modes[1:]:
			closing_amounts.setdefault(
				extra,
				flt(next(r for r in payment_rows if r["mode_of_payment"] == extra)["expected_amount"]),
			)

	for row in payment_rows:
		mode = row["mode_of_payment"]
		if mode in closing_amounts:
			row["closing_amount"] = flt(closing_amounts[mode])
		else:
			row["closing_amount"] = flt(row["expected_amount"])
		from nozom_pos.api.period_money_precision import exact_payment_difference
		row["difference"] = exact_payment_difference(
			row["closing_amount"],
			row["expected_amount"],
		)

	taxes = [{"account_head": tx.account_head, "amount": tx.tax_amount} for tx in (taxes_data or [])]

	closing.set("pos_invoices", pos_invoices)
	closing.set("sales_invoices", sales_invoices)
	closing.set(
		"payment_reconciliation",
		[
			{
				"mode_of_payment": r["mode_of_payment"],
				"opening_amount": r["opening_amount"],
				"expected_amount": r["expected_amount"],
				"closing_amount": r["closing_amount"],
				"difference": r["difference"],
			}
			for r in payment_rows
		],
	)
	closing.set("taxes", taxes)

	# Persist denomination breakdown for reprint (custom field) — only when provided
	if has_denom_input and (
		hasattr(closing, "nozom_cash_denomination_json")
		or frappe.get_meta("POS Closing Entry").has_field("nozom_cash_denomination_json")
	):
		closing.nozom_cash_denomination_json = json.dumps(
			{"denominations": denom_rows, "total": denom_total},
			ensure_ascii=False,
		)

	data = {"invoices": invoices, "payments": payments, "taxes": taxes_data}
	return closing, opening, data, payment_rows, denom_rows, denom_total, has_denom_input


@frappe.whitelist()
def get_closing_preview(pos_opening_entry: str):
	frappe.has_permission("POS Closing Entry", "create", throw=True)

	try:
		closing, opening, data, payment_rows, _denoms, _denom_total, _has = _prepare_closing_doc(
			pos_opening_entry
		)
	except Exception as e:
		frappe.log_error(
			title=_("NOZOM POS Close Preview Failed"),
			message=f"Opening Entry: {pos_opening_entry}\n{frappe.get_traceback()}",
		)
		frappe.throw(
			_("Could not prepare closing for Opening Entry {0}: {1}").format(
				pos_opening_entry, str(e) or e.__class__.__name__
			),
			title=_("POS Closing Failed"),
		)

	# Remove binary float noise before cashflow serialization.
	from nozom_pos.api.period_money_precision import normalize_payment_rows

	currency_precision = int(
		frappe.db.get_default("currency_precision") or 2
	)

	if currency_precision not in (2, 3):
		raise ValueError("UNSUPPORTED_MONETARY_PRECISION")

	payment_rows = normalize_payment_rows(
		payment_rows, precision=currency_precision
	)

	session = normalize_opening_session(opening)
	invoices = data.get("invoices") or []
	names = [d.name if not isinstance(d, dict) else d.get("name") for d in invoices]
	names = [n for n in names if n]
	stats = _invoice_payment_stats(names)
	sales = _sales_summary(invoices)
	currency = frappe.get_cached_value("Company", opening.company, "default_currency")

	cash_rows = [r for r in payment_rows if r.get("type") == "Cash"]
	cash_opening = session["opening_cash_total"]
	cash_sales = 0.0
	cash_expected = cash_opening
	if cash_rows:
		# Prefer live payment_rows sum (includes sales) for expected/sales
		cash_opening = sum(flt(r["opening_amount"]) for r in cash_rows)
	cash_sales = sum(flt(r.get("sales_amount") or 0) for r in cash_rows)
	cash_expected = sum(flt(r["expected_amount"]) for r in cash_rows)

	preview = {
		"opening": {
			"name": opening.name,
			"company": opening.company,
			"pos_profile": opening.pos_profile,
			"user": opening.user,
			"period_start_date": opening.period_start_date,
			"posting_date": opening.posting_date,
			"status": opening.status,
		},
		"period_policy": __import__("nozom_pos.api.period_policy_storage", fromlist=["opening_policy_context"]).opening_policy_context(
			opening, has_field=lambda dt, field: frappe.get_meta(dt).has_field(field)
		),
		"session": session,
		"period_end_date": closing.period_end_date,
		"currency": currency,
		"sales": sales,
		"payments": payment_rows,
		"cash": {
			"opening_cash": cash_opening,
			"cash_sales": cash_sales,
			"expected_cash": cash_expected,
			"modes": [r["mode_of_payment"] for r in cash_rows],
			"opening_denominations_available": session["denominations_available"],
			"opening_denominations": session["denominations"],
			"opening_denomination_message": session["opening_denomination_message"],
		},
		"denominations": DENOMS,
		"stats": stats,
		"invoice_count": len(invoices),
		"grand_total": flt(closing.grand_total),
		"net_total": flt(closing.net_total),
		"total_quantity": flt(closing.total_quantity),
		"total_taxes_and_charges": flt(closing.total_taxes_and_charges),
	}

	# Display-only classification: never change native closing reconciliation here.
	from nozom_pos.api.period_cashflow_preview import get_prior_period_preview
	preview["prior_period_cashflow"] = get_prior_period_preview(
		opening_name=opening.name, payment_rows=payment_rows
	)
	# Informational proposal only. Never mutate ERPNext's closing/payment rows.
	from nozom_pos.api.period_drawer_plan import build_drawer_plan
	preview["prior_period_drawer_plan"] = build_drawer_plan(
		payment_rows=payment_rows,
		cashflow=preview["prior_period_cashflow"],
		precision=currency_precision,
	)
	preview["payment_display_breakdown"] = _payment_display_breakdown(
		invoices, payment_rows
	)
	return preview


def _is_lock_timeout(exc: BaseException) -> bool:
	"""MariaDB lock wait (error 1205) surfaced as Frappe QueryTimeoutError."""
	seen = set()
	current = exc
	while current is not None and id(current) not in seen:
		seen.add(id(current))
		if isinstance(current, frappe.QueryTimeoutError):
			return True
		text = str(current).lower()
		if "lock wait timeout" in text or "(1205," in text or " 1205," in text:
			return True
		current = current.__cause__ or current.__context__
	return False


def _closings_for_opening(pos_opening_entry: str) -> list[dict]:
	return frappe.get_all(
		"POS Closing Entry",
		filters={
			"pos_opening_entry": pos_opening_entry,
			"docstatus": ["<", 2],
		},
		fields=[
			"name",
			"status",
			"docstatus",
			"error_message",
			"modified",
			"creation",
			"period_end_date",
			"pos_profile",
			"company",
			"grand_total",
			"net_total",
			"total_quantity",
		],
		order_by="modified desc, name desc",
	)


def _select_canonical_closing(rows: list) -> dict:
	"""Pick one closing for an opening. Never auto-submit every historical duplicate."""
	active = [row for row in rows or [] if cint(_row_get(row, "docstatus")) < 2]
	submitted = [
		row
		for row in active
		if cint(_row_get(row, "docstatus")) == 1 and (_row_get(row, "status") or "") == "Submitted"
	]
	if len(submitted) > 1:
		return {"action": "ambiguous", "reason": "MULTIPLE_SUBMITTED", "closings": submitted}
	if len(submitted) == 1:
		return {"action": "completed", "closing": submitted[0]}

	queued = [
		row
		for row in active
		if cint(_row_get(row, "docstatus")) == 1 and (_row_get(row, "status") or "") == "Queued"
	]
	if len(queued) > 1:
		return {"action": "ambiguous", "reason": "MULTIPLE_QUEUED", "closings": queued}
	if len(queued) == 1:
		return {"action": "processing", "closing": queued[0]}

	other_submitted = [row for row in active if cint(_row_get(row, "docstatus")) == 1]
	if len(other_submitted) > 1:
		return {"action": "ambiguous", "reason": "MULTIPLE_SUBMITTED", "closings": other_submitted}
	if len(other_submitted) == 1:
		return {"action": "retry_submitted", "closing": other_submitted[0]}

	drafts = [row for row in active if cint(_row_get(row, "docstatus")) == 0]
	if drafts:
		return {"action": "retry_draft", "closing": drafts[0], "duplicates": drafts[1:]}

	return {"action": "create"}


def _row_get(row, key, default=None):
	if row is None:
		return default
	if isinstance(row, dict):
		return row.get(key, default)
	getter = getattr(row, "get", None)
	if callable(getter):
		value = getter(key)
		return default if value is None else value
	return getattr(row, key, default)


def _flags_for_row(row) -> dict:
	status = _row_get(row, "status") or ""
	docstatus = cint(_row_get(row, "docstatus"))
	completed = docstatus == 1 and status == "Submitted"
	processing = docstatus == 1 and status == "Queued"
	failed = status == "Failed"
	# Draft, or a failed document that can be submitted/retried again.
	retryable = (not completed and not processing) and (docstatus == 0 or failed)
	return {
		"retryable": bool(retryable),
		"processing": bool(processing),
		"queued": bool(processing),
		"completed": bool(completed),
		"failed": bool(failed),
	}


def _with_closing_flags(payload: dict, row) -> dict:
	payload.update(_flags_for_row(row))
	payload.setdefault("reason", None)
	payload.setdefault("ambiguous", False)
	return payload


def _state_from_row(row, pos_opening_entry: str, *, reason=None, duplicates=None) -> dict:
	name = _row_get(row, "name")
	status = _row_get(row, "status") or "Draft"
	payload = {
		"name": name,
		"closing_entry": name,
		"status": status,
		"document_status": status,
		"docstatus": cint(_row_get(row, "docstatus")),
		"pos_opening_entry": pos_opening_entry,
		"opening_entry": pos_opening_entry,
		"error_message": (_row_get(row, "error_message") or "") or "",
		"period_end_date": _row_get(row, "period_end_date"),
		"pos_profile": _row_get(row, "pos_profile"),
		"company": _row_get(row, "company"),
		"grand_total": flt(_row_get(row, "grand_total") or 0),
		"net_total": flt(_row_get(row, "net_total") or 0),
		"total_quantity": flt(_row_get(row, "total_quantity") or 0),
		"reason": reason,
		"ambiguous": False,
		"duplicate_closings": [(_row_get(item, "name")) for item in (duplicates or [])],
	}
	return _with_closing_flags(payload, row)


def _ambiguous_state(pos_opening_entry: str, choice: dict) -> dict:
	names = [_row_get(row, "name") for row in choice.get("closings") or []]
	return {
		"name": None,
		"closing_entry": None,
		"status": "Ambiguous",
		"document_status": None,
		"docstatus": None,
		"pos_opening_entry": pos_opening_entry,
		"opening_entry": pos_opening_entry,
		"error_message": _(
			"More than one POS Closing Entry exists for this opening. Review {0} before closing again."
		).format(", ".join(names)),
		"reason": choice.get("reason") or "AMBIGUOUS",
		"ambiguous": True,
		"duplicate_closings": names,
		"retryable": False,
		"processing": False,
		"queued": False,
		"completed": False,
		"failed": False,
	}


def _closing_state_for_opening(pos_opening_entry: str) -> dict:
	choice = _select_canonical_closing(_closings_for_opening(pos_opening_entry))
	action = choice.get("action")
	if action == "ambiguous":
		return _ambiguous_state(pos_opening_entry, choice)
	if action == "create":
		return {
			"name": None,
			"closing_entry": None,
			"status": None,
			"document_status": None,
			"docstatus": None,
			"pos_opening_entry": pos_opening_entry,
			"opening_entry": pos_opening_entry,
			"error_message": "",
			"reason": "NOT_FOUND",
			"ambiguous": False,
			"duplicate_closings": [],
			"retryable": False,
			"processing": False,
			"queued": False,
			"completed": False,
			"failed": False,
		}
	return _state_from_row(
		choice.get("closing"),
		pos_opening_entry,
		duplicates=choice.get("duplicates"),
	)


def _child_rows(doc, fieldname: str) -> list[dict]:
	rows = []
	for row in doc.get(fieldname) or []:
		data = row.as_dict() if hasattr(row, "as_dict") else dict(row)
		for key in (
			"name",
			"owner",
			"creation",
			"modified",
			"modified_by",
			"docstatus",
			"idx",
			"parent",
			"parentfield",
			"parenttype",
			"doctype",
		):
			data.pop(key, None)
		rows.append(data)
	return rows


def _copy_prepared_closing(existing, prepared):
	"""Refresh safe totals on the same draft. Does not create another closing."""
	for fieldname in (
		"period_end_date",
		"posting_date",
		"posting_time",
		"grand_total",
		"net_total",
		"total_quantity",
		"total_taxes_and_charges",
	):
		existing.set(fieldname, prepared.get(fieldname))

	if prepared.get("nozom_cash_denomination_json"):
		existing.set("nozom_cash_denomination_json", prepared.get("nozom_cash_denomination_json"))

	existing.set("pos_invoices", _child_rows(prepared, "pos_invoices"))
	existing.set("sales_invoices", _child_rows(prepared, "sales_invoices"))
	existing.set("payment_reconciliation", _child_rows(prepared, "payment_reconciliation"))
	existing.set("taxes", _child_rows(prepared, "taxes"))

	if cint(existing.docstatus) == 0 and existing.status == "Failed":
		existing.status = "Draft"
		existing.error_message = None

	existing.save()
	frappe.db.commit()
	existing.reload()
	return existing


def _lock_timeout_result(closing, opening_name: str) -> dict:
	try:
		closing.reload()
	except Exception:
		frappe.db.rollback()
	payload = _state_from_row(closing, opening_name, reason="DB_LOCK_TIMEOUT")
	payload["status"] = "Retryable"
	payload["retryable"] = True
	payload["processing"] = False
	payload["queued"] = False
	payload["completed"] = False
	payload["failed"] = False
	payload["error_message"] = _(
		"The closing was saved but the database was busy. Retry uses the same Closing Entry."
	)
	return payload


def _parse_closing_amounts(payment_reconciliation) -> dict:
	if isinstance(payment_reconciliation, str):
		try:
			payment_reconciliation = json.loads(payment_reconciliation or "[]")
		except Exception:
			payment_reconciliation = []
	closing_amounts = {}
	for row in payment_reconciliation or []:
		if not isinstance(row, dict):
			continue
		mode = row.get("mode_of_payment")
		if mode:
			closing_amounts[mode] = flt(row.get("closing_amount"))
	return closing_amounts


def _parse_denominations(cash_denominations):
	if isinstance(cash_denominations, str):
		try:
			return json.loads(cash_denominations or "[]")
		except Exception:
			return None
	return cash_denominations


# NOZOM STAGE11I REPORT SNAPSHOT

def _build_closing_report_snapshot(prepared, opening, data, payment_rows):
    """Capture server-derived display metadata; no native accounting mutation."""
    invoices = data.get("invoices") or []
    sales = _sales_summary(invoices)
    split = _payment_display_breakdown(invoices, payment_rows)
    original = {r.get("mode_of_payment"): r for r in payment_rows}
    final = {r.mode_of_payment: r for r in prepared.payment_reconciliation or []}
    cash_modes = {r.get("mode_of_payment") for r in payment_rows if r.get("type") == "Cash"}
    prior_rows = []
    available = set(original) == set(final) and len(original) == len(payment_rows) and len(final) == len(prepared.payment_reconciliation or [])
    if available:
        for mode, row in final.items():
            prior = flt(row.expected_amount) - flt(original[mode].get("expected_amount"))
            if prior < -0.000001:
                available = False
                break
            prior_rows.append({"mode_of_payment": mode, "prior_period_collections": round(prior, 2)})
    opening_cash = sum(flt(r.opening_amount) for m,r in final.items() if m in cash_modes)
    expected = sum(flt(r.expected_amount) for m,r in final.items() if m in cash_modes)
    actual = sum(flt(r.closing_amount) for m,r in final.items() if m in cash_modes)
    return {
        "version": 1,
        "currency": frappe.get_cached_value("Company", opening.company, "default_currency"),
        "sales": {"sales_detail": sales.get("sales_detail"), "returns_detail": sales.get("returns_detail"), "grand_total": sales.get("grand_total")},
        "payment_display_breakdown": split,
        "prior_period_cashflow": {
            "ready_for_closing_reconciliation": available,
            "prior_period_collections": sum(r["prior_period_collections"] for r in prior_rows) if available else None,
            "by_mode": prior_rows if available else [],
        },
        "cash": {
            "opening_cash": round(opening_cash, 2),
            "cash_revenue": round(expected-opening_cash, 2),
            "expected_cash": round(expected, 2),
            "actual_cash": round(actual, 2),
            "difference": round(actual-expected, 2),
        },
    }


def _attach_closing_report_snapshot(prepared, opening, data, payment_rows):
    if not frappe.get_meta("POS Closing Entry").has_field("nozom_cash_denomination_json"):
        return
    raw = prepared.get("nozom_cash_denomination_json")
    payload = json.loads(raw) if raw else {}
    if not isinstance(payload, dict):
        raise ValueError("INVALID_CLOSING_DENOMINATION_PAYLOAD")
    payload["report_snapshot"] = _build_closing_report_snapshot(prepared, opening, data, payment_rows)
    prepared.nozom_cash_denomination_json = json.dumps(payload, ensure_ascii=False, allow_nan=False)


def _submit_existing_or_new(
	pos_opening_entry: str,
	closing_amounts: dict,
	period_end_date,
	cash_denominations,
	prior_reconciliation=None,
	original_payment_reconciliation=None,
):
	choice = _select_canonical_closing(_closings_for_opening(pos_opening_entry))
	action = choice.get("action")

	if action == "ambiguous":
		return _ambiguous_state(pos_opening_entry, choice)

	if action in ("completed", "processing"):
		return _state_from_row(choice.get("closing"), pos_opening_entry)

	if action == "retry_submitted":
		closing = frappe.get_doc("POS Closing Entry", _row_get(choice.get("closing"), "name"))
		opening_name = closing.pos_opening_entry
		try:
			closing.retry()
		except Exception as e:
			frappe.db.rollback()
			if _is_lock_timeout(e):
				return _lock_timeout_result(closing, opening_name)
			raise
		closing.reload()
		if closing.status == "Failed":
			frappe.throw(
				(closing.error_message or "").strip() or _("Could not close POS period."),
				title=_("POS Closing Failed"),
			)
		return _state_from_row(closing, opening_name)

	prepared = None
	opening = None
	payment_rows = None
	denom_rows = None
	denom_total = None
	try:
		prepared, opening, _data, payment_rows, denom_rows, denom_total, _has = _prepare_closing_doc(
			pos_opening_entry,
			closing_amounts=closing_amounts,
			period_end=period_end_date,
			cash_denominations=cash_denominations,
		)
	except Exception as e:
		frappe.log_error(
			title=_("NOZOM POS Close Prepare Failed"),
			message=f"Opening Entry: {pos_opening_entry}\n{frappe.get_traceback()}",
		)
		frappe.throw(
			_("Could not prepare closing for Opening Entry {0}: {1}").format(
				pos_opening_entry, str(e) or e.__class__.__name__
			),
			title=_("POS Closing Failed"),
		)

	if prior_reconciliation is not None:
		# The native ledger is authoritative. Do not modify sales, VAT, or invoices.
		from nozom_pos.api.period_prior_closing_runtime import strict_match_native_rows
		prepared.set("payment_reconciliation", prior_reconciliation)
		strict_match_native_rows(prepared, prior_reconciliation)

	_attach_closing_report_snapshot(prepared, opening, _data, payment_rows)

	if action == "retry_draft":
		closing = frappe.get_doc("POS Closing Entry", _row_get(choice.get("closing"), "name"))
		closing = _copy_prepared_closing(closing, prepared)
	else:
		# Commit the draft before submit so a lock timeout cannot erase it.
		closing = prepared
		closing.insert()
		frappe.db.commit()
		closing.reload()

	prior_ctx = None
	if prior_reconciliation is not None:
		if original_payment_reconciliation is None:
			raise ValueError('MISSING_ORIGINAL_CASHIER_COUNTS')
		prior_ctx = {
			'closing': closing.name,
			'opening': pos_opening_entry,
			'payment_reconciliation': original_payment_reconciliation,
			'cash_denominations': cash_denominations,
		}
	previous_ctx = getattr(frappe.flags, 'nozom_prior_closing_context', None)
	frappe.flags.nozom_prior_closing_context = prior_ctx
	try:
		closing.submit()
	except Exception as e:
		frappe.db.rollback()
		if _is_lock_timeout(e):
			return _lock_timeout_result(closing, opening.name)
		err_msg = str(e)
		try:
			closing.reload()
			err_msg = (closing.error_message or "").strip() or err_msg
			if closing.docstatus == 0 and closing.status != "Failed":
				closing.db_set("status", "Failed", update_modified=False)
			if not closing.error_message:
				closing.db_set("error_message", str(err_msg)[:1400], update_modified=False)
			frappe.db.commit()
		except Exception:
			frappe.db.rollback()
		frappe.throw(
			err_msg or _("Could not close POS period."),
			title=_("POS Closing Failed"),
		)
	finally:
		frappe.flags.nozom_prior_closing_context = previous_ctx

	closing.reload()

	# >=10 invoices: ERPNext has already queued the merge. Return now.
	# The client polls. Do not block this request on the background job.
	if closing.status == "Failed":
		frappe.throw(
			(closing.error_message or "").strip() or _("Could not close POS period."),
			title=_("POS Closing Failed"),
		)

	result = _closing_result_dict(closing, opening, payment_rows, denom_rows, denom_total)
	if choice.get("duplicates"):
		result["duplicate_closings"] = [_row_get(row, "name") for row in choice.get("duplicates") or []]
	return result


@frappe.whitelist()
def get_prior_collection_closing_review(
	pos_opening_entry: str, payment_reconciliation=None, cash_denominations=None,
):
	"""Read-only UI gate. Never authorizes closing, collection, or GL posting.

	The authoritative submit hook and closing_collection_guard remain unchanged.
	If records exist, return a cashier-visible blocked verdict only after the
	server has run its independently verified, no-write reconciliation preview.
	"""
	frappe.has_permission('POS Closing Entry', 'create', throw=True)
	frappe.has_permission('POS Closing Entry', 'submit', throw=True)
	if not isinstance(pos_opening_entry, str) or not pos_opening_entry.strip():
		frappe.throw(_('POS Opening Entry is required.'))
	opening = frappe.get_doc('POS Opening Entry', pos_opening_entry)
	if not frappe.has_permission('POS Opening Entry', 'read', doc=opening):
		frappe.throw(_('Not permitted to inspect POS opening'), frappe.PermissionError)
	if opening.docstatus != 1 or opening.status != 'Open':
		frappe.throw(_('POS Opening Entry is not open.'))
	if not frappe.db.exists('DocType', 'NOZOM POS Collection'):
		return {'prior_collection_blocked': False, 'review_only': True}
	prior_exists = frappe.db.exists(
		'NOZOM POS Collection', {'collecting_pos_opening_entry': pos_opening_entry}
	)
	if not prior_exists:
		return {'prior_collection_blocked': False, 'review_only': True}
	from nozom_pos.api.period_drawer_submit_preflight import get_closing_reconciliation_preflight
	preflight = get_closing_reconciliation_preflight(
		pos_opening_entry, payment_reconciliation, cash_denominations=cash_denominations
	)
	if (preflight.get('submission_authorized') is not False
			or preflight.get('write_authorized') is not False
			or preflight['native_reconciliation_preview'].get('posting_authorized') is not False):
		raise ValueError('UNEXPECTED_RECONCILIATION_AUTHORIZATION')
	# Stage70: compare the verified ledger plan against the actual *unsaved*
	# native ERPNext closing document. No ledger/closing writes and no submit.
	from nozom_pos.api.period_native_collection_candidate import validate_unsaved_native_draft
	prepared, _opening, _data, _payments, _denoms, _total, _has = _prepare_closing_doc(
		pos_opening_entry,
		closing_amounts=_parse_closing_amounts(payment_reconciliation),
		cash_denominations=_parse_denominations(cash_denominations),
	)
	draft_candidate = validate_unsaved_native_draft(
		draft=prepared, opening_name=pos_opening_entry, verified_preflight=preflight,
	)
	pilot_ready = (frappe.conf.get('nozom_pos_prior_collections_enabled') is True
		and frappe.conf.get('nozom_pos_prior_closing_enabled') is True)
	if pilot_ready:
		from nozom_pos.api.period_prior_closing_runtime import validated_closing_plan
		validated_closing_plan(pos_opening_entry, payment_reconciliation, cash_denominations)
	return {
		'prior_collection_blocked': not pilot_ready,
		'review_only': not pilot_ready,
		'reason': 'PRIOR_COLLECTIONS_NOT_IN_CLOSING_RECONCILIATION',
		'previous_period_collections_total': preflight['previous_period_collections_total'],
		'proposed_payment_reconciliation': draft_candidate['candidate_payment_reconciliation'],
		'native_draft_verified': True,
	}


@frappe.whitelist()
def submit_closing_entry(
	pos_opening_entry: str,
	payment_reconciliation=None,
	period_end_date=None,
	cash_denominations=None,
):
	"""Create or reuse one POS Closing Entry for this opening, then submit it."""
	frappe.has_permission("POS Closing Entry", "create", throw=True)
	frappe.has_permission("POS Closing Entry", "submit", throw=True)

	closing_amounts = _parse_closing_amounts(payment_reconciliation)
	cash_denominations = _parse_denominations(cash_denominations)
	lock_name = f"nozom_pos_closing_{pos_opening_entry}"

	try:
		with filelock(lock_name, timeout=_CLOSE_LOCK_TIMEOUT):
			# Verify explicit cashier counts for any existing prior-period ledger entries.
			# This is READ ONLY: it does not authorize accounting writes or relax
			# the existing fail-closed collection guard below.
			prior_proposal = None
			if frappe.db.exists("DocType", "NOZOM POS Collection"):
				prior_exists = frappe.db.exists(
					"NOZOM POS Collection", {"collecting_pos_opening_entry": pos_opening_entry}
				)
				if prior_exists:
					from nozom_pos.api.period_prior_closing_runtime import validated_closing_plan
					prior_proposal = validated_closing_plan(
						pos_opening_entry, payment_reconciliation, cash_denominations
					)
			else:
				# Existing empty-ledger closing behavior remains unchanged.
				from nozom_pos.api.period_closing_collection_guard import enforce_opening_collection_guard
				enforce_opening_collection_guard(pos_opening_entry)
			return _submit_existing_or_new(
				pos_opening_entry,
				closing_amounts,
				period_end_date,
				cash_denominations,
				prior_reconciliation=prior_proposal,
				original_payment_reconciliation=payment_reconciliation,
			)
	except LockTimeoutError:
		state = _closing_state_for_opening(pos_opening_entry)
		state["reason"] = "CLOSE_IN_PROGRESS"
		if not state.get("completed"):
			state["processing"] = True
			state["queued"] = True
			if not state.get("closing_entry"):
				state["status"] = "Processing"
		return state


@frappe.whitelist()
def get_closing_entry_status(closing_entry: str):
	"""Poll POS Closing Entry status while background merge runs."""
	frappe.has_permission("POS Closing Entry", "read", throw=True)
	row = frappe.db.get_value(
		"POS Closing Entry",
		closing_entry,
		["name", "status", "docstatus", "error_message", "pos_opening_entry"],
		as_dict=True,
	)
	if not row:
		frappe.throw(_("POS Closing Entry {0} not found.").format(closing_entry))
	return _state_from_row(row, row.pos_opening_entry)


@frappe.whitelist()
def get_closing_state_for_opening(pos_opening_entry: str):
	"""Authoritative closing state for one POS Opening Entry."""
	frappe.has_permission("POS Closing Entry", "read", throw=True)
	if not pos_opening_entry:
		frappe.throw(_("POS Opening Entry is required."))
	return _closing_state_for_opening(pos_opening_entry)


@frappe.whitelist()
def get_closing_report_data(closing_entry: str):
	"""Load saved closing + denomination breakdown for reprint."""
	frappe.has_permission("POS Closing Entry", "read", throw=True)
	doc = frappe.get_doc("POS Closing Entry", closing_entry)
	doc.check_permission("read")
	denoms = []
	report_snapshot = None
	actual = 0.0
	actual_available = False
	raw = getattr(doc, "nozom_cash_denomination_json", None) or ""
	if raw:
		try:
			parsed = json.loads(raw)
			candidate = parsed.get("report_snapshot")
			if isinstance(candidate, dict) and candidate.get("version") == 1:
				report_snapshot = candidate
			denoms = parsed.get("denominations") or []
			if parsed.get("total") is not None:
				actual = flt(parsed.get("total"))
				actual_available = True
		except Exception:
			denoms = []

	currency = frappe.get_cached_value("Company", doc.company, "default_currency")
	payments = []
	for r in doc.payment_reconciliation or []:
		payments.append(
			{
				"mode_of_payment": r.mode_of_payment,
				"type": frappe.db.get_value("Mode of Payment", r.mode_of_payment, "type"),
				"opening_amount": flt(r.opening_amount),
				"expected_amount": flt(r.expected_amount),
				"closing_amount": flt(r.closing_amount),
				"difference": flt(r.difference),
			}
		)

	cash_expected = sum(
		flt(r.expected_amount)
		for r in (doc.payment_reconciliation or [])
		if frappe.db.get_value("Mode of Payment", r.mode_of_payment, "type") == "Cash"
	)
	cash_opening = sum(
		flt(r.opening_amount)
		for r in (doc.payment_reconciliation or [])
		if frappe.db.get_value("Mode of Payment", r.mode_of_payment, "type") == "Cash"
	)
	if not actual_available:
		actual = sum(
			flt(r.closing_amount)
			for r in (doc.payment_reconciliation or [])
			if frappe.db.get_value("Mode of Payment", r.mode_of_payment, "type") == "Cash"
		)

	report = {
		"name": doc.name,
		"company": doc.company,
		"pos_profile": doc.pos_profile,
		"user": doc.user,
		"pos_opening_entry": doc.pos_opening_entry,
		"period_start_date": doc.period_start_date,
		"period_end_date": doc.period_end_date,
		"grand_total": flt(doc.grand_total),
		"net_total": flt(doc.net_total),
		"total_quantity": flt(doc.total_quantity),
		"invoice_count": len(doc.pos_invoices or []) + len(doc.sales_invoices or []),
		"payments": payments,
		"denominations": denoms,
		"cash": {
			"opening_cash": cash_opening,
			"expected_cash": cash_expected,
			"actual_cash": actual,
			"difference": flt(actual) - flt(cash_expected),
		},
		"currency": currency,
		"status": doc.status,
		"report_snapshot": report_snapshot,
		"total_taxes_and_charges": flt(doc.total_taxes_and_charges),
	}

	# NOZOM STAGE11L2 — Historical report recovery.
	# A saved original snapshot always takes priority.
	if report.get("report_snapshot") is None:
		from nozom_pos.api.closing_report_recovery import recover_report
		report["report_snapshot"] = recover_report(doc, report)

	return report



def _opening_profile_options(company):
    """Resolve allowed profiles using ERPNext user permissions."""
    user = frappe.session.user

    profiles = frappe.get_list(
        "POS Profile",
        filters={"company": company, "disabled": 0},
        fields=["name"],
        order_by="name asc",
        limit_page_length=0,
    )

    assigned = []
    unrestricted = []

    from erpnext.selling.page.point_of_sale.point_of_sale import (
        check_pos_profile_access,
    )

    for row in profiles:
        try:
            check_pos_profile_access(row.name)
        except frappe.PermissionError:
            continue

        profile = frappe.get_doc("POS Profile", row.name)

        if profile.disabled or profile.company != company:
            continue

        users = profile.get("applicable_for_users") or []
        matches = [r for r in users if r.user == user]

        if matches:
            assigned.append({
                "name": profile.name,
                "is_default": any(
                    int(r.default or 0) == 1 for r in matches
                ),
            })
        elif not any(r.user for r in users):
            unrestricted.append({
                "name": profile.name,
                "is_default": False,
            })

    # Match ERPNext assigned-profile precedence.
    return assigned or unrestricted


def _validate_opening_profile(pos_profile, company):
    allowed = _opening_profile_options(company)

    if pos_profile not in {r["name"] for r in allowed}:
        frappe.throw(
            _("You are not authorized to use this POS Profile."),
            frappe.PermissionError,
        )

    return allowed


@frappe.whitelist()
def get_opening_defaults(pos_profile: str | None = None, company: str | None = None):
	frappe.has_permission("POS Opening Entry", "create", throw=True)

	company = company or frappe.defaults.get_user_default("company") or frappe.db.get_single_value(
		"Global Defaults", "default_company"
	)
	allowed_profiles = _opening_profile_options(company)

	if pos_profile:
		_validate_opening_profile(pos_profile, company)
	else:
		default_profiles = [
			r["name"] for r in allowed_profiles if r["is_default"]
		]
		if len(default_profiles) == 1:
			pos_profile = default_profiles[0]
		elif len(allowed_profiles) == 1:
			pos_profile = allowed_profiles[0]["name"]

	payments = []
	currency = None
	if pos_profile:
		# Fresh profile — newly added payment modes must appear without cache wipe.
		profile = frappe.get_doc("POS Profile", pos_profile)
		company = profile.company or company
		currency = frappe.get_cached_value("Company", company, "default_currency") if company else None
		for pay in profile.payments or []:
			payments.append(
				{
					"mode_of_payment": pay.mode_of_payment,
					"opening_amount": 0,
					"type": frappe.db.get_value("Mode of Payment", pay.mode_of_payment, "type")
					or "General",
				}
			)

	existing = frappe.get_all(
		"POS Opening Entry",
		filters={
			"user": frappe.session.user,
			"pos_closing_entry": ["in", ["", None]],
			"docstatus": 1,
			"status": "Open",
		},
		fields=["name", "pos_profile", "company"],
		limit=1,
	)

	return {
		"company": company,
		"pos_profile": pos_profile,
		"user": frappe.session.user,
		"posting_date": frappe.utils.nowdate(),
		"posting_time": frappe.utils.nowtime(),
		"period_start_date": frappe.utils.now_datetime(),
		"currency": currency,
		"payments": payments,
		"denominations": DENOMS,
		"allowed_profiles": allowed_profiles,
		"existing_open": existing[0] if existing else None,
	}


@frappe.whitelist()
def submit_opening_entry(
	pos_profile: str,
	company: str,
	balance_details=None,
	cash_denominations=None,
	idempotency_key: str | None = None,
    cash_count_mode: str | None = None,
    direct_cash_amount=None,
):
	"""Create + submit POS Opening Entry (Desk-equivalent) with NOZOM cash count."""
	frappe.has_permission("POS Opening Entry", "create", throw=True)
	frappe.has_permission("POS Opening Entry", "submit", throw=True)

	if not pos_profile or not company:
		frappe.throw(_("Company and POS Profile are required."))

	if isinstance(balance_details, str):
		balance_details = json.loads(balance_details or "[]")
	if isinstance(cash_denominations, str):
		cash_denominations = json.loads(cash_denominations or "[]")

	idempotency_key = (idempotency_key or "").strip()
	if idempotency_key and frappe.get_meta("POS Opening Entry").has_field("nozom_opening_idempotency_key"):
		existing = frappe.db.exists(
			"POS Opening Entry",
			{
				"nozom_opening_idempotency_key": idempotency_key,
				"user": frappe.session.user,
				"company": company,
				"pos_profile": pos_profile,
				"docstatus": ["<", 2],
			},
		)
		if existing:
			return frappe.get_doc("POS Opening Entry", existing).as_dict()

	# Block duplicate active openings for this user
	open_rows = frappe.get_all(
		"POS Opening Entry",
		filters={
			"user": frappe.session.user,
			"pos_closing_entry": ["in", ["", None]],
			"docstatus": 1,
			"status": "Open",
		},
		pluck="name",
		limit=1,
	)
	if open_rows:
		frappe.throw(
			_("POS Opening Entry {0} is already open. Close it before opening a new period.").format(
				open_rows[0]
			)
		)

	# NOZOM STAGE51 OPENING DIRECT CASH MODE
	direct_mode = cash_count_mode == "direct"
	if cash_count_mode not in (None, "", "denoms", "direct"):
		frappe.throw(_("Unsupported opening cash count mode."))
	denom_rows, denom_total, _has_denom = _normalize_denoms(cash_denominations)
	if direct_mode:
		if _has_denom:
			frappe.throw(_("Direct cash total cannot be combined with denominations."))
		raw = str(direct_cash_amount if direct_cash_amount is not None else "").strip()
		if not re.fullmatch(r"\d+(?:\.\d{1,2})?", raw):
			frappe.throw(_("Enter a valid opening cash total with no more than two decimals."))
		try:
			amount_decimal = Decimal(raw)
		except InvalidOperation:
			frappe.throw(_("Invalid opening cash total."))
		if not amount_decimal.is_finite() or amount_decimal > Decimal("999999999"):
			frappe.throw(_("Opening cash total is out of range."))
		denom_total = float(amount_decimal)
		denom_rows = []

	# Build payment balances — Cash MOP opening = denomination total
	# NOZOM STAGE07 CASH INTEGRITY
	_validate_opening_profile(pos_profile, company)
	profile = frappe.get_doc("POS Profile", pos_profile)
	if profile.company != company:
		frappe.throw(_("POS Profile does not belong to the selected company."))

	configured_modes = [
		p.mode_of_payment for p in profile.payments or []
		if p.mode_of_payment
	]

	payments = list(balance_details or [])
	if not payments:
		payments = [
			{"mode_of_payment": mode, "opening_amount": 0}
			for mode in configured_modes
		]

	submitted_modes = [p.get("mode_of_payment") for p in payments]

	if (
		len(submitted_modes) != len(set(submitted_modes))
		or set(submitted_modes) != set(configured_modes)
	):
		frappe.throw(_("Payment methods must match the POS Profile configuration."))

	for mode in submitted_modes:
		if not frappe.db.get_value("Mode of Payment", mode, "enabled"):
			frappe.throw(_("A configured POS payment method is disabled."))

	mop_types = _mop_types([p.get("mode_of_payment") for p in payments if p.get("mode_of_payment")])
	cash_modes = [m for m, t in mop_types.items() if t == "Cash"]
	# NOZOM STAGE05 CASH VALIDATION
	if len(cash_modes) > 1:
		frappe.throw(_(
			"Multiple Cash payment modes are configured. "
			"Configure one cash drawer payment mode before opening the POS period."
		))
	primary_cash = cash_modes[0] if cash_modes else None
	if not primary_cash and (direct_mode or denom_total > 0):
		frappe.throw(_(
			"No Cash payment mode is configured for this POS Profile. "
			"Set the cash drawer Mode of Payment type to Cash."
		))

	normalized = []
	seen = set()
	for row in payments:
		mode = row.get("mode_of_payment")
		if not mode or mode in seen:
			continue
		seen.add(mode)
		opening_amt = flt(row.get("opening_amount"))
		if primary_cash and mode == primary_cash and (direct_mode or _has_denom):
			opening_amt = denom_total
		elif mop_types.get(mode) == "Cash" and mode != primary_cash:
			opening_amt = flt(row.get("opening_amount") or 0)
		normalized.append({"mode_of_payment": mode, "opening_amount": opening_amt})

	if not normalized:
		frappe.throw(_("Please add Mode of payments and opening balance details."))

	doc = frappe.get_doc(
		{
			"doctype": "POS Opening Entry",
			"period_start_date": frappe.utils.now_datetime(),
			"posting_date": frappe.utils.getdate(),
			"user": frappe.session.user,
			"pos_profile": pos_profile,
			"company": company,
		}
	)
	# Verify counted cash was allocated before saving.
	if primary_cash and (direct_mode or _has_denom):
		allocated = sum(
			flt(row.get("opening_amount"))
			for row in normalized
			if row.get("mode_of_payment") == primary_cash
		)
		if abs(allocated - denom_total) > 0.000001:
			frappe.throw(_("Opening cash allocation does not match the counted total."))
	doc.set("balance_details", normalized)

	if frappe.get_meta("POS Opening Entry").has_field("nozom_cash_denomination_json"):
		doc.nozom_cash_denomination_json = json.dumps(
			{"denominations": denom_rows, "total": denom_total, "count_mode": "direct" if direct_mode else "denoms"},
			ensure_ascii=False,
		)
	if idempotency_key and frappe.get_meta("POS Opening Entry").has_field("nozom_opening_idempotency_key"):
		doc.nozom_opening_idempotency_key = idempotency_key

	doc.insert()
	# Original policy is attached to the opening, never read anew at closing.
	from nozom_pos.api.period_policy_storage import persist_opening_policy
	persist_opening_policy(
		doc,
		get_profile=lambda name: frappe.get_doc("POS Profile", name),
		has_field=lambda dt, field: frappe.get_meta(dt).has_field(field),
		write_snapshot=lambda opening, value: opening.db_set("nozom_period_policy_snapshot", value, update_modified=False),
	)
	doc.submit()

	return doc.as_dict()

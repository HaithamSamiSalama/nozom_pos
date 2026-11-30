# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Stage 26/28 — offline financial integrity helpers.

Tax reconstruction uses authorized POS Profile / customer / template configuration
and ERPNext native set_taxes + calculate_taxes_and_totals. Never forces grand_total
or VAT amounts from the browser. Never hardcodes UAE VAT 5%.

Stage 28 hardens: precision=0, multiset payments, opening required both sides,
finite numerics, payment authorization, site-scoped advisory locks, DB error codes.
"""

from __future__ import annotations

import math
from collections import Counter
from typing import Any

import frappe
from frappe import _
from frappe.utils import cint, flt, get_datetime

ALLOWED_DOCTYPES = ("POS Invoice", "Sales Invoice")

# Money fields compared at document precision.
MONEY_FIELDS = (
	"net_total",
	"total_taxes_and_charges",
	"grand_total",
	"rounded_total",
	"rounding_adjustment",
	"paid_amount",
	"change_amount",
	"outstanding_amount",
	"discount_amount",
	"additional_discount_percentage",
)

# MySQL/MariaDB errno → classification
RETRYABLE_ERRNOS = {1205, 1213, 1020}
RETRYABLE_DB_MARKERS = (
	"1020",
	"1213",
	"1205",
	"deadlock",
	"lock wait timeout",
	"try restarting transaction",
	"querydeadlockerror",
	"record has changed since last read",
)
DUPLICATE_ERRNOS = {1062, 1586}
COMMIT_UNCERTAIN_MARKERS = (
	"lost connection",
	"server has gone away",
	"broken pipe",
	"connection reset",
	"can't connect",
	"not connected",
	"gone away",
)


def cstr_safe(value: Any) -> str:
	if value is None:
		return ""
	return str(value).strip()


def money_precision(
	doc: Any,
	fieldname: str,
	parentfield: str | None = None,
	*,
	default: int = 2,
) -> int:
	"""Return field precision. Legitimate precision=0 must not become 2."""
	try:
		if doc is None:
			return default
		raw = (
			doc.precision(fieldname, parentfield)
			if parentfield
			else doc.precision(fieldname)
		)
		if raw is None or raw == "":
			return default
		return int(raw)
	except Exception:
		return default


def money_eq(a: Any, b: Any, precision: int = 2) -> bool:
	return abs(flt(a) - flt(b)) <= (0.5 * (10 ** (-precision))) + 1e-12


def finite_number(value: Any, *, field: str = "value", allow_missing: bool = False) -> float | None:
	"""Parse a financial number. Malformed / non-finite values raise — never become 0."""
	if value is None or value == "":
		if allow_missing:
			return None
		frappe.throw(
			_("Missing financial value for {0}.").format(field),
			frappe.ValidationError,
		)
	try:
		num = float(value)
	except (TypeError, ValueError):
		frappe.throw(
			_("Malformed financial value for {0}: {1}").format(field, value),
			frappe.ValidationError,
		)
	if not math.isfinite(num):
		frappe.throw(
			_("Non-finite financial value for {0}: {1}").format(field, value),
			frappe.ValidationError,
		)
	return num


def optional_number(value: Any, *, field: str = "value") -> float | None:
	"""None/"" → missing (None). Explicit 0 stays 0. Malformed raises."""
	return finite_number(value, field=field, allow_missing=True)


def extract_db_errno(exc: BaseException) -> int | None:
	"""Pull MySQL/MariaDB errno from pymysql / frappe wrappers."""
	for attr in ("errno", "args"):
		raw = getattr(exc, attr, None)
		if attr == "errno" and raw is not None:
			try:
				return int(raw)
			except (TypeError, ValueError):
				pass
		if attr == "args" and raw:
			try:
				return int(raw[0])
			except (TypeError, ValueError, IndexError):
				pass
	cause = getattr(exc, "__cause__", None) or getattr(exc, "orig", None)
	if cause is not None and cause is not exc:
		return extract_db_errno(cause)
	return None


def classify_db_error(exc: BaseException) -> str:
	"""Classify DB errors by errno first, then markers. Not substring-only."""
	errno = extract_db_errno(exc)
	name = getattr(exc.__class__, "__name__", "") or ""
	if errno in RETRYABLE_ERRNOS or name in ("QueryDeadlockError", "QueryTimeoutError"):
		return "retryable"
	if errno in DUPLICATE_ERRNOS or name in ("DuplicateEntryError", "UniqueValidationError"):
		return "duplicate"
	text = f"{name} {exc}".lower()
	if any(m in text for m in COMMIT_UNCERTAIN_MARKERS):
		return "commit_uncertain"
	if any(m in text for m in RETRYABLE_DB_MARKERS):
		return "retryable"
	if "duplicate" in text:
		return "duplicate"
	return "other"


def is_retryable_db_error(exc: BaseException) -> bool:
	return classify_db_error(exc) == "retryable"


def is_commit_uncertain_error(exc: BaseException) -> bool:
	return classify_db_error(exc) == "commit_uncertain"


def extract_expected_snapshot(payload: dict[str, Any]) -> dict[str, Any]:
	"""Immutable offline sale financial expectations from the queued payload."""
	# Preserve duplicate payment rows — do not collapse via set.
	raw_payments = list(payload.get("payments") or [])
	payments = []
	for p in raw_payments:
		amt = optional_number(p.get("amount"), field="payment.amount")
		if amt is None or amt <= 0:
			continue
		payments.append(
			{
				"mode_of_payment": cstr_safe(p.get("mode_of_payment")),
				"amount": amt,
				"account": cstr_safe(p.get("account")) or None,
				"type": cstr_safe(p.get("type")) or None,
			}
		)
	taxes = payload.get("taxes") or []

	def money_field(name: str) -> float | None:
		return optional_number(payload.get(name), field=name)

	return {
		"company": cstr_safe(payload.get("company")),
		"currency": cstr_safe(payload.get("currency")),
		"conversion_rate": optional_number(payload.get("conversion_rate"), field="conversion_rate")
		if payload.get("conversion_rate") not in (None, "")
		else 1.0,
		"pos_profile": cstr_safe(payload.get("pos_profile")),
		"pos_opening": cstr_safe(
			payload.get("nozom_pos_opening_entry")
			or payload.get("pos_opening_entry")
			or payload.get("pos_opening")
		),
		"customer": cstr_safe(payload.get("customer")),
		"net_total": money_field("net_total"),
		"total_taxes_and_charges": (
			money_field("total_taxes_and_charges")
			if payload.get("total_taxes_and_charges") is not None
			and payload.get("total_taxes_and_charges") != ""
			else sum(
				optional_number(
					t.get("tax_amount_after_discount_amount")
					if t.get("tax_amount_after_discount_amount") is not None
					else t.get("tax_amount"),
					field="tax_amount",
				)
				or 0.0
				for t in taxes
			)
		),
		"grand_total": money_field("grand_total"),
		"rounded_total": money_field("rounded_total"),
		"rounding_adjustment": money_field("rounding_adjustment"),
		"paid_amount": (
			money_field("paid_amount")
			if payload.get("paid_amount") is not None and payload.get("paid_amount") != ""
			else sum(p["amount"] for p in payments)
		),
		"change_amount": money_field("change_amount"),
		"outstanding_amount": money_field("outstanding_amount"),
		"discount_amount": money_field("discount_amount"),
		"additional_discount_percentage": money_field("additional_discount_percentage"),
		"payments": payments,
		"items": [
			{
				"item_code": cstr_safe(r.get("item_code")),
				"qty": optional_number(r.get("qty"), field="item.qty"),
				"uom": cstr_safe(r.get("uom")),
				"rate": optional_number(r.get("rate"), field="item.rate"),
				"discount_percentage": optional_number(
					r.get("discount_percentage"), field="item.discount_percentage"
				),
				"discount_amount": optional_number(
					r.get("discount_amount"), field="item.discount_amount"
				),
			}
			for r in (payload.get("items") or [])
			if cstr_safe(r.get("item_code"))
			and (optional_number(r.get("qty"), field="item.qty") or 0) > 0
		],
		"taxes": [
			{
				"account_head": cstr_safe(t.get("account_head")),
				"charge_type": cstr_safe(t.get("charge_type")),
				"rate": optional_number(t.get("rate"), field="tax.rate"),
				"tax_amount": optional_number(
					t.get("tax_amount_after_discount_amount")
					if t.get("tax_amount_after_discount_amount") is not None
					else t.get("tax_amount"),
					field="tax.tax_amount",
				),
				"included_in_print_rate": cint(t.get("included_in_print_rate")),
			}
			for t in taxes
		],
		"taxes_and_charges": cstr_safe(payload.get("taxes_and_charges")),
		"tax_category": cstr_safe(payload.get("tax_category")),
	}


def extract_actual_snapshot(doc: Any) -> dict[str, Any]:
	payments = [
		{
			"mode_of_payment": cstr_safe(p.mode_of_payment),
			"amount": flt(p.amount),
			"account": cstr_safe(getattr(p, "account", None)) or None,
			"type": cstr_safe(getattr(p, "type", None)) or None,
		}
		for p in (doc.get("payments") or [])
		if flt(p.amount) > 0
	]
	taxes = [
		{
			"account_head": cstr_safe(t.account_head),
			"charge_type": cstr_safe(t.charge_type),
			"rate": flt(t.rate),
			"tax_amount": flt(
				getattr(t, "tax_amount_after_discount_amount", None)
				if getattr(t, "tax_amount_after_discount_amount", None) is not None
				else t.tax_amount
			),
			"included_in_print_rate": cint(getattr(t, "included_in_print_rate", 0)),
		}
		for t in (doc.get("taxes") or [])
	]
	return {
		"company": cstr_safe(doc.company),
		"currency": cstr_safe(doc.currency),
		"conversion_rate": flt(doc.conversion_rate if doc.conversion_rate is not None else 1),
		"pos_profile": cstr_safe(doc.pos_profile),
		"pos_opening": cstr_safe(getattr(doc, "nozom_pos_opening_entry", None)),
		"customer": cstr_safe(doc.customer),
		"net_total": flt(doc.net_total),
		"total_taxes_and_charges": flt(doc.total_taxes_and_charges),
		"grand_total": flt(doc.grand_total),
		"rounded_total": flt(doc.rounded_total),
		"rounding_adjustment": flt(getattr(doc, "rounding_adjustment", 0) or 0)
		if getattr(doc, "rounding_adjustment", None) is not None
		else 0.0,
		"paid_amount": flt(doc.paid_amount),
		"change_amount": flt(doc.change_amount),
		"outstanding_amount": flt(doc.outstanding_amount),
		"discount_amount": flt(doc.discount_amount)
		if getattr(doc, "discount_amount", None) is not None
		else 0.0,
		"additional_discount_percentage": flt(doc.additional_discount_percentage)
		if getattr(doc, "additional_discount_percentage", None) is not None
		else 0.0,
		"payments": payments,
		"items": [
			{
				"item_code": cstr_safe(r.item_code),
				"qty": flt(r.qty),
				"uom": cstr_safe(r.uom),
				"rate": flt(r.rate),
				"discount_percentage": flt(r.discount_percentage)
				if getattr(r, "discount_percentage", None) is not None
				else 0.0,
				"discount_amount": flt(r.discount_amount)
				if getattr(r, "discount_amount", None) is not None
				else 0.0,
			}
			for r in (doc.get("items") or [])
		],
		"taxes": taxes,
		"taxes_and_charges": cstr_safe(doc.taxes_and_charges),
		"tax_category": cstr_safe(getattr(doc, "tax_category", None)),
		"docstatus": cint(doc.docstatus),
		"name": cstr_safe(doc.name),
		"doctype": cstr_safe(doc.doctype),
	}


def payment_multiset(payments: list[dict[str, Any]], *, include_account: bool = False) -> Counter:
	"""Multiset of payment rows — identical duplicate rows are preserved as counts."""
	keys = []
	for p in payments or []:
		mop = cstr_safe(p.get("mode_of_payment"))
		amt = round(flt(p.get("amount")), 6)
		if include_account:
			keys.append((mop, amt, cstr_safe(p.get("account"))))
		else:
			keys.append((mop, amt))
	return Counter(keys)


def payable_total(snap: dict[str, Any]) -> float:
	"""Invoice payable under either rounding mode (rounded_total or grand_total)."""
	rt = snap.get("rounded_total")
	gt = snap.get("grand_total")
	# When rounded_total is present and non-zero, ERPNext uses it as payable.
	# disable_rounded_total stores rounded_total as 0 — use grand_total.
	if rt is not None and flt(rt) != 0:
		return flt(rt)
	return flt(gt)


def reconcile_snapshots(
	expected: dict[str, Any],
	actual: dict[str, Any],
	*,
	doc: Any | None = None,
	require_submitted: bool = False,
) -> dict[str, Any]:
	"""Compare expected offline sale vs authoritative calculated document."""
	diffs: list[dict[str, Any]] = []

	def add(field: str, exp: Any, act: Any, kind: str = "mismatch"):
		diffs.append({"field": field, "expected": exp, "actual": act, "kind": kind})

	if require_submitted and cint(actual.get("docstatus")) != 1:
		add("docstatus", 1, actual.get("docstatus"), "not_submitted")

	for field in ("company", "currency", "pos_profile", "customer"):
		if cstr_safe(expected.get(field)) and cstr_safe(expected.get(field)) != cstr_safe(
			actual.get(field)
		):
			add(field, expected.get(field), actual.get(field), "scope")

	# Opening identity required on BOTH sides — missing actual must not pass.
	exp_opening = cstr_safe(expected.get("pos_opening"))
	act_opening = cstr_safe(actual.get("pos_opening"))
	if not exp_opening:
		add("pos_opening", None, act_opening or None, "missing_expected_opening")
	elif not act_opening:
		add("pos_opening", exp_opening, None, "missing_actual_opening")
	elif exp_opening != act_opening:
		add("pos_opening", exp_opening, act_opening, "opening")

	p_conv = money_precision(doc, "conversion_rate") if doc else 6
	if not money_eq(expected.get("conversion_rate"), actual.get("conversion_rate"), p_conv):
		add(
			"conversion_rate",
			expected.get("conversion_rate"),
			actual.get("conversion_rate"),
		)

	# Items — use child-row precision for qty/rate/discounts.
	exp_items = expected.get("items") or []
	act_items = actual.get("items") or []
	if len(exp_items) != len(act_items):
		add("items.length", len(exp_items), len(act_items))
	else:
		for idx, (e_row, a_row) in enumerate(zip(exp_items, act_items)):
			prefix = f"items[{idx}]"
			if e_row.get("item_code") != a_row.get("item_code"):
				add(f"{prefix}.item_code", e_row.get("item_code"), a_row.get("item_code"))
			p_qty = money_precision(doc, "qty", "items") if doc else 3
			if not money_eq(e_row.get("qty"), a_row.get("qty"), p_qty):
				add(f"{prefix}.qty", e_row.get("qty"), a_row.get("qty"))
			if cstr_safe(e_row.get("uom")) and cstr_safe(e_row.get("uom")) != cstr_safe(
				a_row.get("uom")
			):
				add(f"{prefix}.uom", e_row.get("uom"), a_row.get("uom"))
			p_rate = money_precision(doc, "rate", "items") if doc else 2
			if not money_eq(e_row.get("rate"), a_row.get("rate"), p_rate):
				add(f"{prefix}.rate", e_row.get("rate"), a_row.get("rate"))
			p_d_pct = money_precision(doc, "discount_percentage", "items") if doc else 2
			# Distinguish missing (None) from explicit zero.
			e_dp = e_row.get("discount_percentage")
			a_dp = a_row.get("discount_percentage")
			if e_dp is not None and not money_eq(e_dp, a_dp if a_dp is not None else 0, p_d_pct):
				add(f"{prefix}.discount_percentage", e_dp, a_dp)
			p_d_amt = money_precision(doc, "discount_amount", "items") if doc else 2
			e_da = e_row.get("discount_amount")
			a_da = a_row.get("discount_amount")
			if e_da is not None and not money_eq(e_da, a_da if a_da is not None else 0, p_d_amt):
				add(f"{prefix}.discount_amount", e_da, a_da)

	# Document money fields including discounts + rounding_adjustment.
	for field in (
		"net_total",
		"total_taxes_and_charges",
		"grand_total",
		"paid_amount",
		"change_amount",
		"outstanding_amount",
		"discount_amount",
		"additional_discount_percentage",
		"rounding_adjustment",
	):
		p = money_precision(doc, field) if doc else 2
		exp_v = expected.get(field)
		act_v = actual.get(field)
		# Missing expected (None) for legacy optional fields: only compare when present.
		if exp_v is None and field in (
			"discount_amount",
			"additional_discount_percentage",
			"rounding_adjustment",
			"change_amount",
			"outstanding_amount",
		):
			continue
		if not money_eq(exp_v if exp_v is not None else 0, act_v if act_v is not None else 0, p):
			add(field, exp_v, act_v)

	# Rounded total / payable under both rounding modes.
	p_round = money_precision(doc, "rounded_total") if doc else 2
	exp_rounded = expected.get("rounded_total")
	act_rounded = actual.get("rounded_total")
	if exp_rounded is not None and flt(exp_rounded) != 0 and act_rounded is not None and flt(act_rounded) != 0:
		if not money_eq(exp_rounded, act_rounded, p_round):
			add("rounded_total", exp_rounded, act_rounded)
	elif exp_rounded is not None and flt(exp_rounded) != 0 and (act_rounded is None or flt(act_rounded) == 0):
		if not money_eq(exp_rounded, actual.get("grand_total"), p_round):
			add("rounded_total", exp_rounded, act_rounded)

	exp_payable = payable_total(expected)
	act_payable = payable_total(actual)
	if not money_eq(exp_payable, act_payable, p_round):
		add("payable_total", exp_payable, act_payable)

	# Payments — multiset (duplicate identical rows must not collapse).
	exp_pay = payment_multiset(expected.get("payments") or [], include_account=False)
	act_pay = payment_multiset(actual.get("payments") or [], include_account=False)
	if exp_pay != act_pay:
		add("payments", sorted(exp_pay.elements()), sorted(act_pay.elements()))

	# Payment accounts when both sides carry account evidence.
	exp_with_acct = [p for p in (expected.get("payments") or []) if p.get("account")]
	act_with_acct = [p for p in (actual.get("payments") or []) if p.get("account")]
	if exp_with_acct:
		exp_acct = payment_multiset(expected.get("payments") or [], include_account=True)
		act_acct = payment_multiset(actual.get("payments") or [], include_account=True)
		if exp_acct != act_acct:
			add("payment_accounts", sorted(exp_acct.elements()), sorted(act_acct.elements()))

	# Taxes — charge type, rate, inclusion, amount.
	exp_taxes = expected.get("taxes") or []
	act_taxes = actual.get("taxes") or []
	if exp_taxes:
		if len(exp_taxes) != len(act_taxes):
			add("taxes.length", len(exp_taxes), len(act_taxes))
		else:
			for idx, (e_tax, a_tax) in enumerate(zip(exp_taxes, act_taxes)):
				prefix = f"taxes[{idx}]"
				if e_tax.get("account_head") and e_tax.get("account_head") != a_tax.get(
					"account_head"
				):
					add(f"{prefix}.account_head", e_tax.get("account_head"), a_tax.get("account_head"))
				if e_tax.get("charge_type") and e_tax.get("charge_type") != a_tax.get("charge_type"):
					add(f"{prefix}.charge_type", e_tax.get("charge_type"), a_tax.get("charge_type"))
				p_rate = money_precision(doc, "rate", "taxes") if doc else 2
				if e_tax.get("rate") is not None and not money_eq(
					e_tax.get("rate"), a_tax.get("rate"), p_rate
				):
					add(f"{prefix}.rate", e_tax.get("rate"), a_tax.get("rate"))
				if cint(e_tax.get("included_in_print_rate")) != cint(
					a_tax.get("included_in_print_rate")
				):
					add(
						f"{prefix}.included_in_print_rate",
						e_tax.get("included_in_print_rate"),
						a_tax.get("included_in_print_rate"),
					)
				p_tax = money_precision(doc, "tax_amount", "taxes") if doc else 2
				if e_tax.get("tax_amount") is not None and not money_eq(
					e_tax.get("tax_amount"), a_tax.get("tax_amount"), p_tax
				):
					add(f"{prefix}.tax_amount", e_tax.get("tax_amount"), a_tax.get("tax_amount"))
	elif (
		expected.get("total_taxes_and_charges") is not None
		and flt(expected.get("total_taxes_and_charges")) > 0
		and not act_taxes
	):
		add("taxes", "expected non-empty", [])

	# Tax category / template
	if cstr_safe(expected.get("taxes_and_charges")) and cstr_safe(
		expected.get("taxes_and_charges")
	) != cstr_safe(actual.get("taxes_and_charges")):
		add(
			"taxes_and_charges",
			expected.get("taxes_and_charges"),
			actual.get("taxes_and_charges"),
			"tax_template",
		)
	if cstr_safe(expected.get("tax_category")) and cstr_safe(
		expected.get("tax_category")
	) != cstr_safe(actual.get("tax_category")):
		add(
			"tax_category",
			expected.get("tax_category"),
			actual.get("tax_category"),
			"tax_category",
		)

	ok = len(diffs) == 0
	return {
		"ok": ok,
		"diffs": diffs,
		"expected": expected,
		"actual": actual,
		"error_code": None if ok else "FINANCIAL_MISMATCH",
	}


def resolve_authorized_tax_context(doc: Any, payload: dict[str, Any] | None = None) -> dict[str, Any]:
	"""Authoritative tax template / category from POS Profile + customer.

	Client-provided tax accounts/rates are evidence only — never trusted as source.
	"""
	payload = payload or {}
	profile = frappe.get_cached_doc("POS Profile", doc.pos_profile)
	template = cstr_safe(profile.taxes_and_charges)
	tax_category = ""
	if doc.customer:
		tax_category = cstr_safe(
			frappe.db.get_value("Customer", doc.customer, "tax_category")
		)
	if not tax_category:
		tax_category = cstr_safe(profile.tax_category)

	client_template = cstr_safe((payload or {}).get("taxes_and_charges"))
	if client_template and template and client_template != template:
		frappe.throw(
			_("Offline tax template {0} is not authorized for POS Profile {1}.").format(
				client_template, profile.name
			),
			frappe.ValidationError,
		)

	return {
		"taxes_and_charges": template,
		"tax_category": tax_category,
		"profile_taxes_and_charges": template,
		"account_for_change_amount": cstr_safe(profile.account_for_change_amount),
	}


def apply_authorized_taxes(doc: Any, payload: dict[str, Any] | None = None) -> dict[str, Any]:
	"""Populate taxes via ERPNext native set_taxes using authorized context."""
	ctx = resolve_authorized_tax_context(doc, payload)
	doc.taxes_and_charges = ctx["taxes_and_charges"] or None
	if ctx["tax_category"]:
		doc.tax_category = ctx["tax_category"]
	if ctx["account_for_change_amount"] and not doc.account_for_change_amount:
		doc.account_for_change_amount = ctx["account_for_change_amount"]

	doc.set("taxes", [])
	if doc.taxes_and_charges:
		doc.set_taxes()
	return ctx


def legacy_tax_evidence_sufficient(payload: dict[str, Any]) -> bool:
	"""Legacy queued payloads may omit template — require enough evidence to reconstruct."""
	if cstr_safe(payload.get("taxes_and_charges")):
		return True
	taxes = payload.get("taxes") or []
	if taxes:
		return True
	net = optional_number(payload.get("net_total"), field="net_total")
	grand = optional_number(payload.get("grand_total"), field="grand_total")
	tax_total = optional_number(payload.get("total_taxes_and_charges"), field="total_taxes_and_charges")
	if (
		tax_total is not None
		and tax_total == 0
		and net is not None
		and grand is not None
		and money_eq(net, grand, 2)
	):
		return True
	profile = cstr_safe(payload.get("pos_profile"))
	if profile and frappe.db.exists("POS Profile", profile):
		return True
	return False


def posting_datetime_from_payload(created_at: Any) -> tuple[Any, str] | None:
	"""Convert offline created_at (UTC ISO) to site-local posting date/time.

	Invalid / missing timestamps return None — caller must NOT silently use now().
	"""
	if not created_at:
		return None
	try:
		from frappe.utils import convert_utc_to_system_timezone
		from datetime import timezone

		raw = get_datetime(created_at)
		if raw is None:
			return None
		if raw.tzinfo is None:
			raw = raw.replace(tzinfo=timezone.utc)
		local = convert_utc_to_system_timezone(raw)
		if getattr(local, "tzinfo", None) is not None:
			local_naive = local.replace(tzinfo=None)
		else:
			local_naive = local
		return local_naive.date(), local_naive.strftime("%H:%M:%S")
	except Exception:
		return None


def financial_mismatch_result(
	key: str,
	local_id: str | None,
	reconciliation: dict[str, Any],
	*,
	doctype: str | None = None,
	name: str | None = None,
) -> dict[str, Any]:
	return {
		"status": "CONFLICT",
		"error_code": "FINANCIAL_MISMATCH",
		"idempotency_key": key,
		"local_uuid": local_id,
		"doctype": doctype,
		"name": name,
		"message": _("Offline sale financial totals do not match the authoritative invoice."),
		"differences": reconciliation.get("diffs") or [],
		"expected": reconciliation.get("expected"),
		"actual": reconciliation.get("actual"),
	}


def idempotency_lock_name(key: str) -> str:
	"""Site/database-scoped advisory lock name (MariaDB GET_LOCK ≤ 64 chars)."""
	import hashlib

	site = cstr_safe(getattr(frappe.local, "site", None) or "")
	db = ""
	try:
		db = cstr_safe(frappe.conf.get("db_name") or "")
	except Exception:
		db = ""
	scope = site or db or "nosite"
	scope_hash = hashlib.sha1(scope.encode("utf-8")).hexdigest()[:8]
	key_hash = hashlib.sha1(cstr_safe(key).encode("utf-8")).hexdigest()[:20]
	return f"nz_{scope_hash}_{key_hash}"


def acquire_idempotency_lock(key: str, timeout_sec: int = 15) -> bool:
	name = idempotency_lock_name(key)
	row = frappe.db.sql("SELECT GET_LOCK(%s, %s)", (name, int(timeout_sec)))
	return bool(row and cint(row[0][0]) == 1)


def release_idempotency_lock(key: str) -> None:
	name = idempotency_lock_name(key)
	try:
		frappe.db.sql("SELECT RELEASE_LOCK(%s)", (name,))
	except Exception:
		pass


def resolve_payment_accounts(
	doc: Any, payments: list[dict[str, Any]]
) -> list[dict[str, Any]]:
	"""Authorize + resolve Mode of Payment accounts without mutating the inbound payload.

	Returns a new list of payment dicts with authoritative account/type filled in.
	Rejects missing authorized mapping. Does not swallow DB/authorization errors.
	"""
	from erpnext.accounts.doctype.sales_invoice.sales_invoice import get_bank_cash_account

	company = cstr_safe(doc.company)
	profile_name = cstr_safe(doc.pos_profile)
	if not company or not profile_name:
		frappe.throw(_("Company and POS Profile are required for payment authorization."))

	profile = frappe.get_doc("POS Profile", profile_name)
	if cstr_safe(profile.company) != company:
		frappe.throw(
			_("POS Profile {0} does not belong to company {1}.").format(profile_name, company)
		)

	authorized_mops: dict[str, dict[str, Any]] = {}
	for row in profile.get("payments") or []:
		mop = cstr_safe(row.mode_of_payment)
		if mop:
			authorized_mops[mop] = {
				"default": cint(getattr(row, "default", 0)),
				"allow_in_returns": cint(getattr(row, "allow_in_returns", 0)),
			}

	resolved: list[dict[str, Any]] = []
	for pay in payments or []:
		# Copy — never mutate immutable incoming evidence.
		entry = {
			"mode_of_payment": cstr_safe(pay.get("mode_of_payment")),
			"amount": finite_number(pay.get("amount"), field="payment.amount"),
			"account": cstr_safe(pay.get("account")) or None,
			"type": cstr_safe(pay.get("type")) or None,
		}
		mop = entry["mode_of_payment"]
		if not mop:
			frappe.throw(_("Mode of Payment is required."), frappe.ValidationError)

		# Mode must be enabled globally.
		mop_doc = frappe.get_cached_doc("Mode of Payment", mop)
		if cint(getattr(mop_doc, "enabled", 1)) != 1:
			frappe.throw(
				_("Mode of Payment {0} is disabled.").format(mop),
				frappe.ValidationError,
			)

		# Mode must be authorized on the POS Profile.
		if mop not in authorized_mops:
			frappe.throw(
				_("Mode of Payment {0} is not authorized for POS Profile {1}.").format(
					mop, profile_name
				),
				frappe.ValidationError,
			)

		# Authoritative account from Mode of Payment Account for this company.
		authorized_account = cstr_safe(get_bank_cash_account(mop, company).get("account"))
		if not authorized_account:
			frappe.throw(
				_("No authorized payment account mapped for {0} / {1}.").format(mop, company),
				frappe.ValidationError,
			)

		# Account must belong to the invoice company.
		acct_company = frappe.db.get_value("Account", authorized_account, "company")
		if cstr_safe(acct_company) != company:
			frappe.throw(
				_("Payment account {0} does not belong to company {1}.").format(
					authorized_account, company
				),
				frappe.ValidationError,
			)

		client_account = entry.get("account")
		if client_account and client_account != authorized_account:
			frappe.throw(
				_("Payment account {0} is not authorized for {1}.").format(client_account, mop),
				frappe.ValidationError,
			)

		# Payment type from authoritative server Mode of Payment data.
		server_type = cstr_safe(getattr(mop_doc, "type", None))
		entry["account"] = authorized_account
		entry["type"] = server_type or entry.get("type")
		resolved.append(entry)

	return resolved


def validate_payment_accounts(doc: Any, payments: list[dict[str, Any]]) -> None:
	"""Backward-compatible wrapper: authorize payments, write resolved accounts onto copies.

	Mutates the *list items that are dicts* only when callers pass mutable working
	copies. Prefer resolve_payment_accounts for immutable payload safety.
	"""
	resolved = resolve_payment_accounts(doc, payments)
	# Update caller list in place with resolved rows (working copy pattern).
	payments[:] = resolved

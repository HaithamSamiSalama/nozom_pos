# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Volatile stock + customer financial refresh — Stage 17/19/35.

Separated from immutable catalog/customer masters. Uses ERPNext authoritative
helpers for outstanding/credit limit; stock observations use available-for-sale
qty (Bin.actual_qty − reserved_stock − POS reserved), matching online POS.
Does not post GL or Stock Ledger.
"""

from __future__ import annotations

from typing import Any

import frappe
from frappe import _
from frappe.utils import cint, flt, now_datetime

from nozom_pos.api.catalog import (
	_load_profile,
	cstr_safe,
	resolve_item_group_filter,
	_group_sql_filter,
)
from nozom_pos.api.customers import _filter_readable, resolve_customer_group_filter

SUPPORTED_INVOICE_DOCTYPES = frozenset({"POS Invoice", "Sales Invoice"})
STOCK_BATCH_SIZE = 500
FINANCE_BATCH_SIZE = 200


def _pos_reserved_map(warehouse: str, codes: list[str]) -> dict[str, float]:
	"""POS Invoice reserved qty per item for one warehouse (stock UOM)."""
	if not warehouse or not codes:
		return {}
	from erpnext.accounts.doctype.pos_invoice.pos_invoice import get_pos_reserved_qty_map

	raw = get_pos_reserved_qty_map(set(codes), {warehouse})
	return {code: flt(raw.get((code, warehouse), 0.0)) for code in codes}


def _assert_stock_read() -> None:
	frappe.has_permission("Bin", "read", throw=True)
	frappe.has_permission("Item", "read", throw=True)


def _assert_finance_read() -> None:
	frappe.has_permission("Customer", "read", throw=True)


def _parse_name_list(raw: list | str | None) -> list[str]:
	if isinstance(raw, str):
		raw = frappe.parse_json(raw)
	return [cstr_safe(c) for c in (raw or []) if cstr_safe(c)]


def _eligible_item_codes(profile: Any, codes: list[str]) -> list[str]:
	"""Keep only non-disabled sales items inside the authorized item-group scope."""
	if not codes:
		return []
	group_filter = resolve_item_group_filter(profile.name)
	groups, empty = _group_sql_filter(group_filter)
	if empty:
		return []

	params: dict[str, Any] = {"codes": tuple(codes)}
	group_clause = ""
	if groups is not None:
		group_clause = "AND item.item_group in %(groups)s"
		params["groups"] = tuple(groups)

	rows = frappe.db.sql(
		f"""
		SELECT item.name
		FROM `tabItem` item
		WHERE item.name in %(codes)s
			AND item.disabled = 0
			AND IFNULL(item.has_variants, 0) = 0
			AND IFNULL(item.is_sales_item, 1) = 1
			{group_clause}
		""",
		params,
		as_dict=True,
	)
	allowed = {r.name for r in rows or []}
	# Preserve request order; drop unauthorized/unknown without inventing rows as stock.
	return [c for c in codes if c in allowed]


def _assert_warehouse_authorized(profile: Any, warehouse: str) -> str:
	wh = cstr_safe(warehouse or profile.warehouse)
	if not wh:
		frappe.throw(_("Warehouse is required for stock refresh."), frappe.ValidationError)
	frappe.has_permission("Warehouse", "read", doc=wh, throw=True)
	# Profile primary warehouse is always allowed; alternates must exist and be readable.
	if wh != cstr_safe(profile.warehouse):
		if not frappe.db.exists("Warehouse", wh):
			frappe.throw(_("Warehouse {0} not found.").format(wh), frappe.DoesNotExistError)
		wh_company = cstr_safe(frappe.db.get_value("Warehouse", wh, "company"))
		if wh_company and wh_company != cstr_safe(profile.company):
			frappe.throw(
				_("Warehouse {0} is not in company {1}.").format(wh, profile.company),
				frappe.PermissionError,
			)
	return wh


def _fetch_stock_chunk(warehouse: str, codes: list[str]) -> list[dict[str, Any]]:
	if not codes:
		return []
	rows = frappe.db.sql(
		"""
		SELECT bin.item_code, bin.actual_qty, bin.reserved_stock, bin.stock_uom, bin.modified,
			item.is_stock_item
		FROM `tabBin` bin
		INNER JOIN `tabItem` item ON item.name = bin.item_code
		WHERE bin.warehouse = %(warehouse)s
			AND bin.item_code in %(codes)s
			AND item.disabled = 0
		""",
		{"warehouse": warehouse, "codes": tuple(codes)},
		as_dict=True,
	)
	by_code = {r.item_code: r for r in rows or []}
	# is_stock_item for codes without a Bin row
	missing = [c for c in codes if c not in by_code]
	stock_flags = {}
	if missing:
		for row in frappe.get_all(
			"Item",
			filters={"name": ("in", missing)},
			fields=["name", "is_stock_item", "stock_uom"],
			limit_page_length=len(missing),
		) or []:
			stock_flags[row.name] = row

	pos_reserved = _pos_reserved_map(warehouse, codes)

	items = []
	for code in codes:
		row = by_code.get(code)
		flag = stock_flags.get(code)
		bin_actual = flt(row.actual_qty) if row else 0.0
		reserved = flt(row.reserved_stock) if row else 0.0
		pos_rsv = flt(pos_reserved.get(code))
		# Align with erpnext get_stock_availability: available for sale.
		available = bin_actual - reserved - pos_rsv
		items.append(
			{
				"item_code": code,
				"warehouse": warehouse,
				# Client baseline uses actual_qty as available-for-sale (incl. reservations).
				"actual_qty": available,
				"bin_actual_qty": bin_actual,
				"reserved_qty": reserved,
				"pos_reserved_qty": pos_rsv,
				"available_qty": available,
				"stock_uom": cstr_safe(row.stock_uom if row else (flag.stock_uom if flag else "")),
				"server_modified": str(row.modified) if row and row.modified else "",
				"is_stock_item": cint(row.is_stock_item if row else (flag.is_stock_item if flag else 0)),
				"observation_ok": True,
			}
		)
	return items


@frappe.whitelist()
def get_stock_batch(
	pos_profile: str,
	item_codes: list | str | None = None,
	warehouse: str | None = None,
) -> dict[str, Any]:
	"""Batched available-for-sale qty for authorized warehouse — stock UOM only.

	Available = Bin.actual_qty − reserved_stock − POS reserved (submitted,
	unconsolidated POS Invoice lines). Processes the full requested list in
	internal chunks. Never silently discards requested eligible codes.
	"""
	_assert_stock_read()
	profile = _load_profile(pos_profile)
	wh = _assert_warehouse_authorized(profile, warehouse)

	requested = _parse_name_list(item_codes)
	codes = _eligible_item_codes(profile, requested)
	rejected = [c for c in requested if c not in set(codes)]

	if not codes:
		return {
			"warehouse": wh,
			"company": cstr_safe(profile.company),
			"observed_at": str(now_datetime()),
			"items": [],
			"requested_count": len(requested),
			"returned_count": 0,
			"rejected_codes": rejected,
			"truncated": False,
			"complete": True,
			"stock_posting_deferred": True,
		}

	items: list[dict[str, Any]] = []
	for i in range(0, len(codes), STOCK_BATCH_SIZE):
		items.extend(_fetch_stock_chunk(wh, codes[i : i + STOCK_BATCH_SIZE]))

	return {
		"warehouse": wh,
		"company": cstr_safe(profile.company),
		"observed_at": str(now_datetime()),
		"items": items,
		"requested_count": len(requested),
		"returned_count": len(items),
		"rejected_codes": rejected,
		"truncated": False,
		"complete": True,
		# POS Invoice stock/GL typically consolidates at closing — Bin may lag submit.
		"stock_posting_deferred": True,
	}


def _finance_row(name: str, company: str, currency: str) -> dict[str, Any]:
	from erpnext.selling.doctype.customer.customer import get_credit_limit, get_customer_outstanding

	outstanding = None
	credit_limit = None
	observation_ok = True
	try:
		outstanding = flt(get_customer_outstanding(name, company))
	except Exception:
		outstanding = None
		observation_ok = False
	try:
		credit_limit = flt(get_credit_limit(name, company))
	except Exception:
		credit_limit = None
		observation_ok = False

	available = None
	# Do not invent available-credit when either observation failed.
	if observation_ok and credit_limit is not None and outstanding is not None and credit_limit > 0:
		available = flt(credit_limit - outstanding)

	return {
		"customer": name,
		"company": company,
		"currency": currency,
		"outstanding_amount": outstanding,
		"credit_limit": credit_limit,
		"available_credit": available,
		"balance_kind": "customer_outstanding",
		"observation_ok": observation_ok,
		"observed_at": str(now_datetime()),
	}


@frappe.whitelist()
def get_customer_financials_batch(
	pos_profile: str,
	customers: list | str | None = None,
) -> dict[str, Any]:
	"""Batched customer outstanding + credit limit via ERPNext helpers.

	Processes the full authorized requested list in chunks. Failed observations
	remain null — never coerced to authoritative zero.
	"""
	_assert_finance_read()
	profile = _load_profile(pos_profile)
	company = cstr_safe(profile.company)
	# Touch customer-group restrictions so callers stay within POS eligibility.
	resolve_customer_group_filter(profile)

	requested = _parse_name_list(customers)
	names = _filter_readable("Customer", requested)
	rejected = [c for c in requested if c not in set(names)]

	currency = frappe.get_cached_value("Company", company, "default_currency") or ""
	out: list[dict[str, Any]] = []
	for i in range(0, len(names), FINANCE_BATCH_SIZE):
		for name in names[i : i + FINANCE_BATCH_SIZE]:
			out.append(_finance_row(name, company, currency))

	return {
		"company": company,
		"currency": currency,
		"observed_at": str(now_datetime()),
		"customers": out,
		"requested_count": len(requested),
		"returned_count": len(out),
		"rejected_codes": rejected,
		"truncated": False,
		"complete": True,
	}


def _validate_invoice_context(profile: Any, doc: Any, doctype: str) -> None:
	inv_company = cstr_safe(getattr(doc, "company", None))
	if inv_company and inv_company != cstr_safe(profile.company):
		frappe.throw(
			_("Invoice company {0} does not match POS Profile company {1}.").format(
				inv_company, profile.company
			),
			frappe.PermissionError,
		)
	inv_profile = cstr_safe(getattr(doc, "pos_profile", None))
	if inv_profile and inv_profile != cstr_safe(profile.name):
		frappe.throw(
			_("Invoice POS Profile {0} does not match authorized profile {1}.").format(
				inv_profile, profile.name
			),
			frappe.PermissionError,
		)
	frappe.has_permission(doctype, "read", doc=doc.name, throw=True)


@frappe.whitelist()
def refresh_after_invoice(
	pos_profile: str,
	invoice_name: str,
	doctype: str | None = None,
) -> dict[str, Any]:
	"""Authoritative volatile refresh after confirmed server invoice identity.

	Uses submitted server document — not client-calculated amounts.
	Doctype is allowlisted. Draft save is never treated as stock posting.
	"""
	_assert_stock_read()
	_assert_finance_read()
	profile = _load_profile(pos_profile)
	invoice_name = cstr_safe(invoice_name)
	doctype = cstr_safe(doctype) or "POS Invoice"
	if doctype not in SUPPORTED_INVOICE_DOCTYPES:
		frappe.throw(
			_("Unsupported invoice doctype {0}.").format(doctype),
			frappe.ValidationError,
		)
	if not invoice_name:
		frappe.throw(_("Invoice name is required."), frappe.ValidationError)

	if not frappe.db.exists(doctype, invoice_name):
		frappe.throw(_("Invoice {0} not found.").format(invoice_name), frappe.DoesNotExistError)

	doc = frappe.get_doc(doctype, invoice_name)
	_validate_invoice_context(profile, doc, doctype)

	if cint(doc.docstatus) != 1:
		return {
			"ok": False,
			"reason": "not_submitted",
			"invoice_name": invoice_name,
			"doctype": doctype,
			"stock": None,
			"financials": None,
			"stock_posting_deferred": True,
			"accounting_posting_deferred": True,
		}

	item_codes = []
	warehouses = set()
	for row in doc.get("items") or []:
		code = cstr_safe(getattr(row, "item_code", None))
		if code:
			item_codes.append(code)
		wh = cstr_safe(getattr(row, "warehouse", None) or profile.warehouse)
		if wh:
			warehouses.add(wh)
	item_codes = sorted(set(item_codes))
	warehouse = cstr_safe(profile.warehouse)

	stock = get_stock_batch(pos_profile, item_codes=item_codes, warehouse=warehouse)
	extra_stock = []
	invoice_warehouses = set(warehouses)
	for wh in invoice_warehouses:
		if wh == warehouse:
			continue
		# Alternate warehouses must be on the invoice AND authorized.
		_assert_warehouse_authorized(profile, wh)
		extra = get_stock_batch(pos_profile, item_codes=item_codes, warehouse=wh)
		extra_stock.extend(extra.get("items") or [])

	customer = cstr_safe(getattr(doc, "customer", None))
	financials = None
	if customer:
		financials = get_customer_financials_batch(pos_profile, customers=[customer])

	consolidated = cstr_safe(getattr(doc, "consolidated_invoice", None))
	# POS Invoice: stock/GL authoritative only after consolidation (or SI mode).
	if doctype == "Sales Invoice":
		stock_deferred = False
		accounting_deferred = False
	else:
		stock_deferred = not bool(consolidated)
		accounting_deferred = not bool(consolidated)

	return {
		"ok": True,
		"invoice_name": invoice_name,
		"doctype": doctype,
		"docstatus": cint(doc.docstatus),
		"customer": customer,
		"company": cstr_safe(getattr(doc, "company", None) or profile.company),
		"consolidated_invoice": consolidated or None,
		"stock_posting_deferred": stock_deferred,
		"accounting_posting_deferred": accounting_deferred,
		"stock": stock,
		"extra_warehouse_stock": extra_stock,
		"financials": financials,
		"observed_at": str(now_datetime()),
	}

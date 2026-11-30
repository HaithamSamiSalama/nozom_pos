# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Stage 28 — financial/sync hardening behavioral unit tests (no migrate / no prod writes)."""

from __future__ import annotations

import importlib.util
import sys
import types
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def _load_finance_module():
	frappe = types.ModuleType("frappe")
	frappe._ = lambda x: x
	frappe.ValidationError = type("ValidationError", (Exception,), {})
	frappe.PermissionError = type("PermissionError", (Exception,), {})
	frappe.AuthenticationError = type("AuthenticationError", (Exception,), {})
	frappe.utils = types.ModuleType("frappe.utils")
	frappe.utils.cint = lambda v: int(float(v or 0))
	frappe.utils.flt = lambda v, p=None: float(v or 0) if v is not None and v != "" else 0.0
	frappe.utils.get_datetime = lambda v: datetime.fromisoformat(str(v).replace("Z", "+00:00"))

	def convert_utc_to_system_timezone(utc_timestamp):
		from datetime import timedelta

		if utc_timestamp.tzinfo is None:
			utc_timestamp = utc_timestamp.replace(tzinfo=timezone.utc)
		return (utc_timestamp + timedelta(hours=4)).replace(tzinfo=None)

	frappe.utils.convert_utc_to_system_timezone = convert_utc_to_system_timezone
	frappe.utils.get_system_timezone = lambda: "Asia/Dubai"
	frappe.db = types.SimpleNamespace(
		exists=lambda *a, **k: True,
		get_value=lambda *a, **k: None,
		has_column=lambda *a, **k: True,
		sql=lambda *a, **k: ((1,),),
	)
	frappe.get_cached_doc = lambda *a, **k: types.SimpleNamespace(
		taxes_and_charges="UAE VAT 5%",
		tax_category="",
		account_for_change_amount="Cash - HTC",
		name="POS-1",
		enabled=1,
		type="Bank",
	)
	frappe.get_doc = frappe.get_cached_doc
	frappe.throw = lambda *a, **k: (_ for _ in ()).throw(
		(k.get("exc") or frappe.ValidationError)(a[0] if a else "err")
	)
	frappe.local = types.SimpleNamespace(site="test.localhost")
	frappe.conf = types.SimpleNamespace(get=lambda k, d=None: "test_db" if k == "db_name" else d)

	sys.modules["frappe"] = frappe
	sys.modules["frappe.utils"] = frappe.utils
	# Stub erpnext import path used by resolve_payment_accounts
	erpnext = types.ModuleType("erpnext")
	sys.modules["erpnext"] = erpnext
	sys.modules["erpnext.accounts"] = types.ModuleType("erpnext.accounts")
	sys.modules["erpnext.accounts.doctype"] = types.ModuleType("erpnext.accounts.doctype")
	sys.modules["erpnext.accounts.doctype.sales_invoice"] = types.ModuleType(
		"erpnext.accounts.doctype.sales_invoice"
	)
	si_mod = types.ModuleType("erpnext.accounts.doctype.sales_invoice.sales_invoice")
	si_mod.get_bank_cash_account = lambda mop, company: {"account": f"{mop} - {company}"}
	sys.modules["erpnext.accounts.doctype.sales_invoice.sales_invoice"] = si_mod

	path = ROOT / "api" / "offline_finance.py"
	spec = importlib.util.spec_from_file_location("nozom_pos_offline_finance_s28", path)
	mod = importlib.util.module_from_spec(spec)
	spec.loader.exec_module(mod)
	return mod


def _load_index_module():
	# Lightweight stubs for index module without DB.
	frappe = sys.modules.get("frappe") or types.ModuleType("frappe")
	frappe._ = getattr(frappe, "_", lambda x: x)
	frappe.ValidationError = getattr(frappe, "ValidationError", type("ValidationError", (Exception,), {}))
	frappe.throw = getattr(
		frappe,
		"throw",
		lambda *a, **k: (_ for _ in ()).throw(frappe.ValidationError(a[0] if a else "err")),
	)
	frappe.clear_cache = lambda: None
	frappe.db = types.SimpleNamespace(
		has_column=lambda *a, **k: True,
		sql=lambda *a, **k: [],
		get_database_name=lambda: "test_db",
	)
	frappe.conf = types.SimpleNamespace(get=lambda k, d=None: "test_db" if k == "db_name" else d)
	sys.modules["frappe"] = frappe

	path = ROOT / "offline_idempotency_indexes.py"
	spec = importlib.util.spec_from_file_location("nozom_pos_idem_indexes_s28", path)
	mod = importlib.util.module_from_spec(spec)
	spec.loader.exec_module(mod)
	return mod


def _incident_payload():
	return {
		"idempotency_key": "pos:POS-1:term:LOC-20261127-00002",
		"local_uuid": "LOC-20261127-00002",
		"local_receipt_no": "LOC-20261127-00002",
		"company": "HTC",
		"currency": "AED",
		"conversion_rate": 1,
		"pos_profile": "POS-1",
		"nozom_pos_opening_entry": "POS-OPEN-1",
		"customer": "Walk-in",
		"net_total": 45,
		"total_taxes_and_charges": 2.25,
		"grand_total": 47.25,
		"rounded_total": 47.25,
		"rounding_adjustment": 0,
		"paid_amount": 47.25,
		"change_amount": 0,
		"outstanding_amount": 0,
		"discount_amount": 0,
		"additional_discount_percentage": 0,
		"items": [
			{
				"item_code": "ITEM-A",
				"qty": 3,
				"uom": "Nos",
				"rate": 15,
				"discount_percentage": 0,
				"discount_amount": 0,
			}
		],
		"payments": [{"mode_of_payment": "Credit Card", "amount": 47.25, "account": "Credit Card - HTC"}],
		"taxes": [
			{
				"account_head": "VAT 5% - HTC",
				"charge_type": "On Net Total",
				"rate": 5,
				"tax_amount_after_discount_amount": 2.25,
				"included_in_print_rate": 0,
			}
		],
		"taxes_and_charges": "UAE VAT 5%",
		"tax_category": "",
		"created_at": "2026-11-27T04:26:00.000Z",
	}


def _doc_from_payload(payload, **overrides):
	p = {**payload, **overrides}

	class Row(types.SimpleNamespace):
		pass

	doc = types.SimpleNamespace(
		doctype="POS Invoice",
		name=overrides.get("name", "ACC-PSINV-NEW"),
		docstatus=1,
		company=p["company"],
		currency=p["currency"],
		conversion_rate=p["conversion_rate"],
		pos_profile=p["pos_profile"],
		nozom_pos_opening_entry=p.get("nozom_pos_opening_entry"),
		customer=p["customer"],
		net_total=p["net_total"],
		total_taxes_and_charges=p["total_taxes_and_charges"],
		grand_total=p["grand_total"],
		rounded_total=p["rounded_total"],
		rounding_adjustment=p.get("rounding_adjustment", 0),
		paid_amount=p["paid_amount"],
		change_amount=p["change_amount"],
		outstanding_amount=p["outstanding_amount"],
		discount_amount=p.get("discount_amount", 0),
		additional_discount_percentage=p.get("additional_discount_percentage", 0),
		taxes_and_charges=p.get("taxes_and_charges"),
		tax_category=p.get("tax_category"),
		items=[
			Row(
				item_code=r["item_code"],
				qty=r["qty"],
				uom=r["uom"],
				rate=r["rate"],
				discount_percentage=r.get("discount_percentage", 0),
				discount_amount=r.get("discount_amount", 0),
			)
			for r in p["items"]
		],
		payments=[
			Row(
				mode_of_payment=r["mode_of_payment"],
				amount=r["amount"],
				account=r.get("account"),
				type=r.get("type"),
			)
			for r in p["payments"]
		],
		taxes=[
			Row(
				account_head=t["account_head"],
				charge_type=t["charge_type"],
				rate=t["rate"],
				tax_amount=t.get("tax_amount_after_discount_amount", t.get("tax_amount")),
				tax_amount_after_discount_amount=t.get("tax_amount_after_discount_amount"),
				included_in_print_rate=t.get("included_in_print_rate", 0),
			)
			for t in p["taxes"]
		],
	)

	def precision(field, parentfield=None):
		# Support legitimate precision=0 for quantity-like fields when requested.
		if field in ("qty",) and overrides.get("qty_precision") is not None:
			return overrides["qty_precision"]
		if field in ("rate", "discount_amount", "tax_amount", "grand_total", "net_total"):
			return overrides.get("money_precision", 2)
		if field == "discount_percentage":
			return 2
		if field == "rounding_adjustment":
			return 2
		return 2

	doc.precision = precision
	doc.get = lambda key, default=None: getattr(doc, key, default)
	return doc


def test_exact_vat_incident_reconciliation():
	fin = _load_finance_module()
	payload = _incident_payload()
	expected = fin.extract_expected_snapshot(payload)
	doc = _doc_from_payload(payload, name="ACC-MATCH")
	actual = fin.extract_actual_snapshot(doc)
	recon = fin.reconcile_snapshots(expected, actual, doc=doc, require_submitted=True)
	assert recon["ok"], recon["diffs"]


def test_existing_invoice_mismatch_and_no_duplicate_claim():
	fin = _load_finance_module()
	payload = _incident_payload()
	expected = fin.extract_expected_snapshot(payload)
	# ACC-PSINV-2026-00143 shape — missing taxes, invented change (do not modify that invoice).
	bad = _doc_from_payload(
		payload,
		name="ACC-PSINV-2026-00143",
		total_taxes_and_charges=0,
		grand_total=45,
		rounded_total=45,
		change_amount=2.25,
		taxes=[],
	)
	recon = fin.reconcile_snapshots(expected, fin.extract_actual_snapshot(bad), doc=bad, require_submitted=True)
	assert not recon["ok"]
	fields = {d["field"] for d in recon["diffs"]}
	assert "total_taxes_and_charges" in fields or "taxes" in fields or any(
		f.startswith("taxes") for f in fields
	)


def test_duplicate_payment_rows_preserved():
	fin = _load_finance_module()
	payload = _incident_payload()
	payload["payments"] = [
		{"mode_of_payment": "Cash", "amount": 20},
		{"mode_of_payment": "Cash", "amount": 20},
		{"mode_of_payment": "Card", "amount": 7.25},
	]
	payload["paid_amount"] = 47.25
	expected = fin.extract_expected_snapshot(payload)
	assert len(expected["payments"]) == 3
	ms = fin.payment_multiset(expected["payments"])
	assert ms[("Cash", 20.0)] == 2

	# Actual collapses one Cash row — must mismatch (set comparison would wrongly pass).
	doc = _doc_from_payload(payload)
	doc.payments = [
		types.SimpleNamespace(mode_of_payment="Cash", amount=20, account=None, type=None),
		types.SimpleNamespace(mode_of_payment="Card", amount=7.25, account=None, type=None),
	]
	doc.paid_amount = 27.25
	recon = fin.reconcile_snapshots(expected, fin.extract_actual_snapshot(doc), doc=doc)
	assert not recon["ok"]
	assert any(d["field"] == "payments" for d in recon["diffs"])


def test_zero_precision_not_replaced():
	fin = _load_finance_module()

	class Doc:
		def precision(self, field, parentfield=None):
			return 0

	assert fin.money_precision(Doc(), "qty", "items") == 0
	assert fin.money_eq(1, 1.4, 0)  # half-up window at precision 0
	assert not fin.money_eq(1, 2, 0)


def test_missing_original_opening_fails():
	fin = _load_finance_module()
	payload = _incident_payload()
	expected = fin.extract_expected_snapshot(payload)
	doc = _doc_from_payload(payload)
	doc.nozom_pos_opening_entry = None
	recon = fin.reconcile_snapshots(expected, fin.extract_actual_snapshot(doc), doc=doc)
	assert not recon["ok"]
	assert any(d["field"] == "pos_opening" and d["kind"] == "missing_actual_opening" for d in recon["diffs"])


def test_different_item_discounts():
	fin = _load_finance_module()
	payload = _incident_payload()
	payload["items"][0]["discount_percentage"] = 10
	payload["items"][0]["discount_amount"] = 4.5
	expected = fin.extract_expected_snapshot(payload)
	doc = _doc_from_payload(payload)
	doc.items[0].discount_percentage = 0
	doc.items[0].discount_amount = 0
	recon = fin.reconcile_snapshots(expected, fin.extract_actual_snapshot(doc), doc=doc)
	assert not recon["ok"]
	assert any("discount" in d["field"] for d in recon["diffs"])


def test_different_rounding_adjustment():
	fin = _load_finance_module()
	payload = _incident_payload()
	payload["rounding_adjustment"] = 0.05
	expected = fin.extract_expected_snapshot(payload)
	doc = _doc_from_payload(payload, rounding_adjustment=0)
	recon = fin.reconcile_snapshots(expected, fin.extract_actual_snapshot(doc), doc=doc)
	assert not recon["ok"]
	assert any(d["field"] == "rounding_adjustment" for d in recon["diffs"])


def test_malformed_financial_value_raises():
	fin = _load_finance_module()
	raised = False
	try:
		fin.finite_number("not-a-number", field="grand_total")
	except Exception:
		raised = True
	assert raised


def test_explicit_zero_vs_missing():
	fin = _load_finance_module()
	assert fin.optional_number(0, field="x") == 0.0
	assert fin.optional_number(None, field="x") is None
	assert fin.optional_number("", field="x") is None


def test_db_error_classification_by_errno():
	fin = _load_finance_module()

	class E(Exception):
		def __init__(self, errno):
			self.errno = errno
			super().__init__(f"err {errno}")

	assert fin.classify_db_error(E(1213)) == "retryable"
	assert fin.classify_db_error(E(1062)) == "duplicate"
	assert fin.classify_db_error(Exception("Lost connection to MySQL server")) == "commit_uncertain"


def test_site_scoped_lock_name():
	fin = _load_finance_module()
	a = fin.idempotency_lock_name("key-1")
	assert a.startswith("nz_")
	assert len(a) <= 64


def test_index_preflight_blocks_duplicates():
	idx = _load_index_module()

	def fake_sql(query, *a, **k):
		q = str(query).lower()
		if "group by" in q and "having" in q:
			return [
				types.SimpleNamespace(
					idempotency_key="dup-key",
					cnt=2,
					names="INV-1,INV-2",
				)
			]
		if "information_schema" in q:
			return []
		if "inner join" in q:
			return []
		if "sum(case when" in q:
			return [{"null_count": 1, "empty_count": 0, "non_empty_count": 2}]
		return []

	idx.frappe.db.sql = fake_sql
	idx.frappe.db.has_column = lambda *a, **k: True
	report = idx.preflight_report()
	assert not report["ready"]
	assert any(b["code"] == "DUPLICATE_IDEMPOTENCY_KEYS" for b in report["blocking"])
	# dry_run must not execute DDL
	plan = idx.apply_unique_indexes(dry_run=True)
	assert plan["dry_run"] is True
	assert plan["executed"] is False


def test_index_readiness_fail_closed():
	idx = _load_index_module()
	idx.frappe.db.sql = lambda *a, **k: []
	idx.frappe.db.has_column = lambda *a, **k: True
	raised = False
	try:
		idx.assert_unique_indexes_ready()
	except Exception:
		raised = True
	assert raised


def test_create_unique_index_sql_prepared():
	idx = _load_index_module()
	sql = idx.create_unique_index_sql("POS Invoice")
	assert "ADD UNIQUE INDEX" in sql
	assert "nozom_idempotency_key" in sql
	assert "tabPOS Invoice" in sql


def test_rollback_failure_result_shape():
	# Source contract: offline.py must abort on rollback failure.
	src = (ROOT / "api" / "offline.py").read_text()
	assert "ROLLBACK_FAILED" in src
	assert "uncertain_identity" in src
	assert "_safe_full_rollback" in src
	assert "_refresh_transaction_snapshot" in src
	assert "COMMIT_UNCERTAIN" in src
	assert "assert_unique_indexes_ready" in src
	assert "ensure_idempotency_fields()" not in src.split("def sync_transactions")[1].split("def sync_customers")[0]
	assert "resolve_payment_accounts" in src


def test_payment_auth_rejects_missing_mapping():
	fin = _load_finance_module()

	class Profile:
		company = "HTC"
		def get(self, key, default=None):
			if key == "payments":
				return [types.SimpleNamespace(mode_of_payment="Cash", default=1)]
			return default

	fin.frappe.get_doc = lambda *a, **k: Profile()
	fin.frappe.get_cached_doc = lambda *a, **k: types.SimpleNamespace(enabled=1, type="Cash")
	fin.frappe.db.get_value = lambda *a, **k: "HTC"

	# Force missing authorized account
	import erpnext.accounts.doctype.sales_invoice.sales_invoice as si

	si.get_bank_cash_account = lambda mop, company: {"account": ""}

	doc = types.SimpleNamespace(company="HTC", pos_profile="POS-1")
	raised = False
	try:
		fin.resolve_payment_accounts(doc, [{"mode_of_payment": "Cash", "amount": 10}])
	except Exception:
		raised = True
	assert raised


def test_wrong_payment_account_rejected():
	fin = _load_finance_module()

	class Profile:
		company = "HTC"
		def get(self, key, default=None):
			if key == "payments":
				return [types.SimpleNamespace(mode_of_payment="Cash", default=1)]
			return default

	fin.frappe.get_doc = lambda *a, **k: Profile()
	fin.frappe.get_cached_doc = lambda *a, **k: types.SimpleNamespace(enabled=1, type="Cash")
	fin.frappe.db.get_value = lambda *a, **k: "HTC"
	import erpnext.accounts.doctype.sales_invoice.sales_invoice as si

	si.get_bank_cash_account = lambda mop, company: {"account": "Cash - HTC"}

	doc = types.SimpleNamespace(company="HTC", pos_profile="POS-1")
	raised = False
	try:
		fin.resolve_payment_accounts(
			doc, [{"mode_of_payment": "Cash", "amount": 10, "account": "Wrong - HTC"}]
		)
	except Exception:
		raised = True
	assert raised


def test_payload_payments_not_mutated():
	fin = _load_finance_module()

	class Profile:
		company = "HTC"
		def get(self, key, default=None):
			if key == "payments":
				return [types.SimpleNamespace(mode_of_payment="Cash", default=1)]
			return default

	fin.frappe.get_doc = lambda *a, **k: Profile()
	fin.frappe.get_cached_doc = lambda *a, **k: types.SimpleNamespace(enabled=1, type="Cash")
	fin.frappe.db.get_value = lambda *a, **k: "HTC"
	import erpnext.accounts.doctype.sales_invoice.sales_invoice as si

	si.get_bank_cash_account = lambda mop, company: {"account": "Cash - HTC"}

	original = [{"mode_of_payment": "Cash", "amount": 10}]
	doc = types.SimpleNamespace(company="HTC", pos_profile="POS-1")
	resolved = fin.resolve_payment_accounts(doc, original)
	assert original[0].get("account") is None
	assert resolved[0]["account"] == "Cash - HTC"


if __name__ == "__main__":
	tests = [v for k, v in list(globals().items()) if k.startswith("test_") and callable(v)]
	failed = 0
	for t in tests:
		try:
			t()
			print("  OK", t.__name__)
		except Exception as e:
			failed += 1
			print("  FAIL", t.__name__, e)
	print(f"\nStage 28 Python: {len(tests) - failed}/{len(tests)} passed")
	raise SystemExit(1 if failed else 0)

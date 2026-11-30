# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Stage 26 — offline financial integrity unit tests (no production DB writes)."""

from __future__ import annotations

import importlib.util
import re
import sys
import types
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def _load_finance_module():
	"""Load offline_finance with a stubbed frappe to avoid site bootstrap."""
	frappe = types.ModuleType("frappe")
	frappe._ = lambda x: x
	frappe.ValidationError = type("ValidationError", (Exception,), {})
	frappe.utils = types.ModuleType("frappe.utils")
	frappe.utils.cint = lambda v: int(float(v or 0))
	frappe.utils.flt = lambda v, p=None: float(v or 0)
	frappe.utils.get_datetime = lambda v: datetime.fromisoformat(str(v).replace("Z", "+00:00"))

	def convert_utc_to_system_timezone(utc_timestamp):
		# Simulate Asia/Dubai (+04:00) without zoneinfo dependency in tests.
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
	)
	frappe.throw = lambda *a, **k: (_ for _ in ()).throw(frappe.ValidationError(a[0] if a else "err"))
	frappe.local = types.SimpleNamespace()

	sys.modules["frappe"] = frappe
	sys.modules["frappe.utils"] = frappe.utils

	path = ROOT / "api" / "offline_finance.py"
	spec = importlib.util.spec_from_file_location("nozom_pos_offline_finance", path)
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
		"paid_amount": 47.25,
		"change_amount": 0,
		"outstanding_amount": 0,
		"items": [{"item_code": "ITEM-A", "qty": 3, "uom": "Nos", "rate": 15}],
		"payments": [{"mode_of_payment": "Credit Card", "amount": 47.25}],
		"taxes": [
			{
				"account_head": "VAT 5% - HTC",
				"charge_type": "On Net Total",
				"rate": 5,
				"tax_amount_after_discount_amount": 2.25,
			}
		],
		"taxes_and_charges": "UAE VAT 5%",
		"created_at": "2026-11-27T04:26:00.000Z",
	}


def _mismatched_actual_doc():
	"""ACC-PSINV-2026-00143 shape — missing taxes, change invented."""
	return types.SimpleNamespace(
		doctype="POS Invoice",
		name="ACC-PSINV-2026-00143",
		docstatus=1,
		company="HTC",
		currency="AED",
		conversion_rate=1,
		pos_profile="POS-1",
		nozom_pos_opening_entry="POS-OPEN-1",
		customer="Walk-in",
		net_total=45,
		total_taxes_and_charges=0,
		grand_total=45,
		rounded_total=45,
		rounding_adjustment=0,
		paid_amount=47.25,
		change_amount=2.25,
		outstanding_amount=0,
		discount_amount=0,
		additional_discount_percentage=0,
		taxes_and_charges=None,
		tax_category=None,
		precision=lambda field: 2,
		get=lambda key: [] if key in ("taxes",) else (
			[
				types.SimpleNamespace(
					item_code="ITEM-A", qty=3, uom="Nos", rate=15, discount_percentage=0, discount_amount=0
				)
			]
			if key == "items"
			else [
				types.SimpleNamespace(
					mode_of_payment="Credit Card", amount=47.25, account="Card - HTC"
				)
			]
			if key == "payments"
			else None
		),
	)


def test_version_target():
	assert re.search(r'__version__\s*=\s*"16\.10\.20"', (ROOT / "__init__.py").read_text())


def test_incident_financial_mismatch():
	mod = _load_finance_module()
	payload = _incident_payload()
	expected = mod.extract_expected_snapshot(payload)
	doc = _mismatched_actual_doc()
	# Patch get to return taxes empty and items/payments
	def _get(key):
		if key == "taxes":
			return []
		if key == "items":
			return [
				types.SimpleNamespace(
					item_code="ITEM-A",
					qty=3,
					uom="Nos",
					rate=15,
					discount_percentage=0,
					discount_amount=0,
				)
			]
		if key == "payments":
			return [
				types.SimpleNamespace(
					mode_of_payment="Credit Card", amount=47.25, account="Card - HTC"
				)
			]
		return None

	doc.get = _get
	actual = mod.extract_actual_snapshot(doc)
	result = mod.reconcile_snapshots(expected, actual, doc=doc, require_submitted=True)
	assert result["ok"] is False
	assert result["error_code"] == "FINANCIAL_MISMATCH"
	fields = {d["field"] for d in result["diffs"]}
	assert "grand_total" in fields or "total_taxes_and_charges" in fields
	assert "change_amount" in fields


def test_exact_match_synced():
	mod = _load_finance_module()
	payload = _incident_payload()
	expected = mod.extract_expected_snapshot(payload)

	def _get(key):
		if key == "taxes":
			return [
				types.SimpleNamespace(
					account_head="VAT 5% - HTC",
					charge_type="On Net Total",
					rate=5,
					tax_amount=2.25,
					tax_amount_after_discount_amount=2.25,
					included_in_print_rate=0,
				)
			]
		if key == "items":
			return [
				types.SimpleNamespace(
					item_code="ITEM-A",
					qty=3,
					uom="Nos",
					rate=15,
					discount_percentage=0,
					discount_amount=0,
				)
			]
		if key == "payments":
			return [
				types.SimpleNamespace(
					mode_of_payment="Credit Card", amount=47.25, account="Card - HTC"
				)
			]
		return None

	doc = types.SimpleNamespace(
		doctype="POS Invoice",
		name="ACC-PSINV-OK",
		docstatus=1,
		company="HTC",
		currency="AED",
		conversion_rate=1,
		pos_profile="POS-1",
		nozom_pos_opening_entry="POS-OPEN-1",
		customer="Walk-in",
		net_total=45,
		total_taxes_and_charges=2.25,
		grand_total=47.25,
		rounded_total=47.25,
		rounding_adjustment=0,
		paid_amount=47.25,
		change_amount=0,
		outstanding_amount=0,
		discount_amount=0,
		additional_discount_percentage=0,
		taxes_and_charges="UAE VAT 5%",
		tax_category="",
		precision=lambda field: 2,
		get=_get,
	)
	actual = mod.extract_actual_snapshot(doc)
	result = mod.reconcile_snapshots(expected, actual, doc=doc, require_submitted=True)
	assert result["ok"] is True


def test_draft_not_synced():
	mod = _load_finance_module()
	payload = _incident_payload()
	expected = mod.extract_expected_snapshot(payload)
	doc = types.SimpleNamespace(
		doctype="POS Invoice",
		name="DRAFT-1",
		docstatus=0,
		company="HTC",
		currency="AED",
		conversion_rate=1,
		pos_profile="POS-1",
		nozom_pos_opening_entry="POS-OPEN-1",
		customer="Walk-in",
		net_total=45,
		total_taxes_and_charges=2.25,
		grand_total=47.25,
		rounded_total=47.25,
		rounding_adjustment=0,
		paid_amount=47.25,
		change_amount=0,
		outstanding_amount=0,
		discount_amount=0,
		additional_discount_percentage=0,
		taxes_and_charges="UAE VAT 5%",
		tax_category="",
		precision=lambda field: 2,
		get=lambda key: [],
	)
	actual = mod.extract_actual_snapshot(doc)
	result = mod.reconcile_snapshots(expected, actual, doc=doc, require_submitted=True)
	assert result["ok"] is False
	assert any(d["field"] == "docstatus" for d in result["diffs"])


def test_utc_to_uae_posting_time():
	mod = _load_finance_module()
	posted = mod.posting_datetime_from_payload("2026-11-27T04:26:00.000Z")
	assert posted is not None
	date, time_str = posted
	assert str(date) == "2026-11-27"
	assert time_str.startswith("08:26")


def test_utc_midnight_date_rollover():
	mod = _load_finance_module()
	# 22:00 UTC → 02:00 next day UAE
	posted = mod.posting_datetime_from_payload("2026-11-26T22:00:00.000Z")
	assert posted is not None
	assert str(posted[0]) == "2026-11-27"
	assert posted[1].startswith("02:00")


def test_retryable_db_errors():
	mod = _load_finance_module()
	assert mod.is_retryable_db_error(Exception("MySQL error 1020: Record has changed"))
	assert mod.is_retryable_db_error(type("QueryDeadlockError", (Exception,), {})("deadlock"))
	assert not mod.is_retryable_db_error(Exception("ValidationError: Customer required"))


def test_zero_rated_evidence():
	mod = _load_finance_module()
	payload = {
		"net_total": 45,
		"grand_total": 45,
		"total_taxes_and_charges": 0,
		"taxes": [],
		"pos_profile": "POS-1",
	}
	assert mod.legacy_tax_evidence_sufficient(payload) is True


def test_cash_change_legitimate():
	mod = _load_finance_module()
	expected = mod.extract_expected_snapshot(
		{
			"company": "HTC",
			"currency": "AED",
			"conversion_rate": 1,
			"pos_profile": "POS-1",
			"customer": "Walk-in",
			"net_total": 45,
			"total_taxes_and_charges": 2.25,
			"grand_total": 47.25,
			"rounded_total": 47.25,
			"paid_amount": 50,
			"change_amount": 2.75,
			"outstanding_amount": 0,
			"items": [{"item_code": "ITEM-A", "qty": 3, "uom": "Nos", "rate": 15}],
			"payments": [{"mode_of_payment": "Cash", "amount": 50}],
			"taxes": [
				{
					"account_head": "VAT 5% - HTC",
					"charge_type": "On Net Total",
					"rate": 5,
					"tax_amount_after_discount_amount": 2.25,
				}
			],
		}
	)
	assert expected["change_amount"] == 2.75
	assert expected["paid_amount"] == 50


def test_source_contracts_stage26():
	offline = (ROOT / "api" / "offline.py").read_text(encoding="utf-8")
	assert "apply_authorized_taxes" in offline
	assert "FINANCIAL_MISMATCH" in offline or "financial_mismatch_result" in offline
	assert "acquire_idempotency_lock" in offline
	assert "frappe.db.commit()" in offline
	assert "frappe.db.rollback()" in offline
	# Must not rely on savepoint rollback after aborting errors as sole strategy
	assert "_sync_one_payload_locked" in offline
	finance = (ROOT / "api" / "offline_finance.py").read_text(encoding="utf-8")
	assert "Never hardcodes" in finance or "Never hardcode" in finance or "never hardcode" in finance.lower()
	sync = (ROOT / "public/js/offline/sync_worker.js").read_text(encoding="utf-8")
	assert "running = true" in sync
	assert "lease_storage_failed" in sync or "Never fail open" in sync or "fail closed" in sync.lower()
	totals = (ROOT / "public/js/offline/totals.js").read_text(encoding="utf-8")
	assert "UNSUPPORTED_OFFLINE_TAX_MODE" in totals or "tax_mode_assessment" in totals
	tx = (ROOT / "public/js/offline/tx_queue.js").read_text(encoding="utf-8")
	assert "address_explicitly_empty" in tx
	assert "recover_stale_syncing" in tx

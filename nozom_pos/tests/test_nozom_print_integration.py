# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""NOZOM Print method resolution, Core entitlements, and Ed25519 tickets."""

from __future__ import annotations

import sys
import time
import types
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch


def _install_frappe():
	frappe = MagicMock()
	frappe._ = lambda t, *a, **k: t
	frappe.utils = types.SimpleNamespace(
		cint=lambda v: int(float(v or 0)),
		cstr=lambda v: "" if v is None else str(v),
		now_datetime=lambda: "2026-11-20 09:00:00",
		get_url=lambda: "https://demo.nozom.cloud",
	)
	conf = MagicMock()
	conf.get = lambda key, default=None: getattr(conf, key, default)
	frappe.conf = conf
	frappe.local = SimpleNamespace(site="demo.nozom.cloud", lang="en", conf=conf)
	frappe.ValidationError = type("ValidationError", (Exception,), {})
	frappe.PermissionError = type("PermissionError", (Exception,), {})
	_store = {}

	class _Cache:
		def set_value(self, key, value, expires_in_sec=None):
			_store[key] = value

		def get_value(self, key):
			return _store.get(key)

	frappe._store = _store
	frappe.cache = lambda: _Cache()
	frappe.db = MagicMock()
	frappe.log_error = MagicMock()
	frappe.throw = lambda msg, *a, **k: (_ for _ in ()).throw(
		frappe.ValidationError(str(msg))
	)
	sys.modules["frappe"] = frappe
	sys.modules["frappe.utils"] = frappe.utils
	return frappe


class PrintingMethodTests(unittest.TestCase):
	@classmethod
	def setUpClass(cls):
		cls.frappe = _install_frappe()
		from nozom_pos.printing.methods import (
			METHOD_BROWSER,
			METHOD_NOZOM_PRINT,
			METHOD_WINDOWS,
			normalize_printing_method,
			resolve_printing_method,
		)

		cls.METHOD_BROWSER = METHOD_BROWSER
		cls.METHOD_WINDOWS = METHOD_WINDOWS
		cls.METHOD_NOZOM_PRINT = METHOD_NOZOM_PRINT
		cls.normalize_printing_method = normalize_printing_method
		cls.resolve_printing_method = resolve_printing_method

	def test_blank_defaults_to_browser(self):
		n = PrintingMethodTests.normalize_printing_method
		r = PrintingMethodTests.resolve_printing_method
		self.assertEqual(n(""), self.METHOD_BROWSER)
		self.assertEqual(n(None), self.METHOD_BROWSER)
		self.assertEqual(r({}), self.METHOD_BROWSER)

	def test_aliases(self):
		n = PrintingMethodTests.normalize_printing_method
		self.assertEqual(n("windows"), self.METHOD_WINDOWS)
		self.assertEqual(n("NOZOM Print"), self.METHOD_NOZOM_PRINT)

	def test_unknown_falls_back_to_browser(self):
		n = PrintingMethodTests.normalize_printing_method
		self.assertEqual(n("laserjet-magic"), self.METHOD_BROWSER)

	def test_never_auto_nozom_from_blank_profile(self):
		r = PrintingMethodTests.resolve_printing_method
		self.assertNotEqual(r({"nozom_printing_method": ""}), self.METHOD_NOZOM_PRINT)


class EntitlementFailClosedTests(unittest.TestCase):
	@classmethod
	def setUpClass(cls):
		cls.frappe = _install_frappe()
		# Lightweight Core stubs so imports succeed.
		core = types.ModuleType("nozom_core")
		integrations = types.ModuleType("nozom_core.integrations")
		sub = types.ModuleType("nozom_core.integrations.subscription_client")
		apps = types.ModuleType("nozom_core.integrations.application_entitlements")
		guard = types.ModuleType("nozom_core.integrations.optional_app_http_guard")

		class ApplicationEntitlementV1:
			def __init__(self, app_id, provisioning_key, status, core, store_type, entitled):
				self.app_id = app_id
				self.provisioning_key = provisioning_key
				self.status = status
				self.core = core
				self.store_type = store_type
				self.entitled = entitled

		class ApplicationEntitlementsContractV1:
			def __init__(self, contract, applications):
				self.contract = contract
				self.applications = applications

			def find_application(self, *keys):
				wanted = {k for k in keys if k}
				for row in self.applications:
					if row.app_id in wanted or row.provisioning_key in wanted:
						return row
				return None

		apps.ApplicationEntitlementV1 = ApplicationEntitlementV1
		apps.ApplicationEntitlementsContractV1 = ApplicationEntitlementsContractV1
		apps.NOZOM_APP_ENTITLEMENTS_V1 = "NOZOM_APP_ENTITLEMENTS_V1"
		apps.get_application_entitlements = MagicMock(return_value=None)
		sub.get_subscription_snapshot = MagicMock()
		guard.evaluate_optional_app_access = lambda row: None

		sys.modules["nozom_core"] = core
		sys.modules["nozom_core.integrations"] = integrations
		sys.modules["nozom_core.integrations.subscription_client"] = sub
		sys.modules["nozom_core.integrations.application_entitlements"] = apps
		sys.modules["nozom_core.integrations.optional_app_http_guard"] = guard
		cls.sub = sub
		cls.apps = apps
		cls.ApplicationEntitlementV1 = ApplicationEntitlementV1
		cls.ApplicationEntitlementsContractV1 = ApplicationEntitlementsContractV1

		from nozom_pos.printing import entitlement as ent_mod

		cls.ent = ent_mod

	def test_blocked_subscription_denies(self):
		self.sub.get_subscription_snapshot.return_value = MagicMock(
			blocked=True,
			status="SUSPENDED",
			source_available=True,
			from_cache=False,
			message="Site blocked",
			message_ar="الموقع موقوف",
			action_url=None,
		)
		result = self.ent.check_nozom_print_entitlement()
		self.assertFalse(result.ok)
		self.assertEqual(result["code"], "SITE_SUBSCRIPTION_BLOCKED")

	def test_billing_url_uses_official_core_path(self):
		self.sub.get_subscription_snapshot.return_value = MagicMock(
			action_url=None,
			blocked=False,
			status="ACTIVE",
			source_available=True,
			from_cache=False,
		)
		url = self.ent.customer_dashboard_billing_url()
		self.assertIn("/dashboard/payments/new", url)
		self.assertNotIn("renew-print", url)

	def test_missing_print_entitlement_fails_closed(self):
		self.sub.get_subscription_snapshot.return_value = MagicMock(
			blocked=False,
			status="ACTIVE",
			source_available=True,
			from_cache=False,
			message=None,
			message_ar=None,
			action_url=None,
		)
		self.apps.get_application_entitlements.return_value = self.ApplicationEntitlementsContractV1(
			contract="NOZOM_APP_ENTITLEMENTS_V1",
			applications=(
				self.ApplicationEntitlementV1(
					app_id="pos-pro",
					provisioning_key="nozom_pos",
					status="INSTALLED",
					core=False,
					store_type="STANDARD",
					entitled=True,
				),
			),
		)
		result = self.ent.check_nozom_print_entitlement()
		self.assertFalse(result.ok)
		self.assertEqual(result["code"], "NOZOM_PRINT_ENTITLEMENT_MISSING")
		self.assertTrue(result.get("message_ar"))

	def test_entitled_pos_and_print_allows(self):
		self.sub.get_subscription_snapshot.return_value = MagicMock(
			blocked=False,
			status="ACTIVE",
			source_available=True,
			from_cache=False,
			message=None,
			message_ar=None,
			action_url=None,
		)
		self.apps.get_application_entitlements.return_value = self.ApplicationEntitlementsContractV1(
			contract="NOZOM_APP_ENTITLEMENTS_V1",
			applications=(
				self.ApplicationEntitlementV1(
					app_id="pos-pro",
					provisioning_key="nozom_pos",
					status="INSTALLED",
					core=False,
					store_type="STANDARD",
					entitled=True,
				),
				self.ApplicationEntitlementV1(
					app_id="nozom-print",
					provisioning_key="nozom_print",
					status="INSTALLED",
					core=False,
					store_type="STANDARD",
					entitled=True,
				),
			),
		)
		result = self.ent.check_nozom_print_entitlement()
		self.assertTrue(result.ok)
		self.assertEqual(result["code"], "OK")


class TicketAndContractTests(unittest.TestCase):
	@classmethod
	def setUpClass(cls):
		cls.frappe = _install_frappe()
		# Stub disk reload helpers so load-only paths stay isolated in unit tests.
		config_mod = types.ModuleType("frappe.config")
		config_mod.clear_site_config_cache = lambda: None
		config_mod.get_site_config = lambda: {
			"nozom_print_ed25519_private_key_hex": getattr(
				cls.frappe.conf, "nozom_print_ed25519_private_key_hex", None
			)
		}
		sys.modules["frappe.config"] = config_mod

		import importlib

		import nozom_pos.printing.contract as contract_mod
		import nozom_pos.printing.ticket as ticket_mod

		contract_mod = importlib.reload(contract_mod)
		ticket_mod = importlib.reload(ticket_mod)

		cls.build_print_job = contract_mod.build_print_job
		cls.job_for_agent = contract_mod.job_for_agent
		cls.resolve_job_type = contract_mod.resolve_job_type
		cls.store_job = contract_mod.store_job
		cls.update_job_status = contract_mod.update_job_status
		cls.issue_print_ticket = ticket_mod.issue_print_ticket
		cls.verify_print_ticket_local = ticket_mod.verify_print_ticket_local
		cls.generate_dev_keypair_hex = ticket_mod.generate_dev_keypair_hex
		cls.JOB_TYPE_RECEIPT = contract_mod.JOB_TYPE_RECEIPT
		cls.JOB_TYPE_RETURN = contract_mod.JOB_TYPE_RETURN
		cls.JOB_TYPE_KITCHEN = contract_mod.JOB_TYPE_KITCHEN
		cls.STATUS_QUEUED = contract_mod.STATUS_QUEUED
		cls.STATUS_SENT = contract_mod.STATUS_SENT

	def setUp(self):
		keys = TicketAndContractTests.generate_dev_keypair_hex()
		self.frappe.conf.nozom_print_ed25519_private_key_hex = keys["private_key_hex"]
		# Keep local.conf in sync for modules that read frappe.local.conf.
		if hasattr(self.frappe, "local"):
			self.frappe.local.conf = self.frappe.conf
		self.public_key_hex = keys["public_key_hex"]
		self.frappe._store.clear()

	def test_job_types(self):
		r = TicketAndContractTests.resolve_job_type
		self.assertEqual(r(is_return=False, kitchen=False), self.JOB_TYPE_RECEIPT)
		self.assertEqual(r(is_return=True, kitchen=False), self.JOB_TYPE_RETURN)
		self.assertEqual(r(is_return=False, kitchen=True), self.JOB_TYPE_KITCHEN)

	def test_ed25519_ticket_roundtrip(self):
		job = TicketAndContractTests.build_print_job(
			doctype="POS Invoice",
			docname="POS-TEST-1",
			job_type=self.JOB_TYPE_RECEIPT,
			device_id="device-1",
			pos_profile="POS",
		)
		ticket = TicketAndContractTests.issue_print_ticket(
			site_id=job["site_id"],
			device_id=job["device_id"],
			job_id=job["job_id"],
			job_type=job["job_type"],
			document_type=job["document_type"],
			document_name=job["document_name"],
			station_id=job["station_id"],
			printer_id=job["printer_id"],
			payload_sha256=job["payload"]["sha256"],
		)
		job["print_ticket"] = ticket
		ok, reason = TicketAndContractTests.verify_print_ticket_local(
			ticket, job=job, public_key_hex=self.public_key_hex
		)
		self.assertTrue(ok, reason)
		self.assertEqual(job["status"], self.STATUS_QUEUED)
		self.assertFalse(job["paper_confirmed"])
		self.assertEqual(job["contract_version"], "1")

		agent = TicketAndContractTests.job_for_agent(job)
		self.assertEqual(agent["contractVersion"], "1")
		self.assertEqual(agent["documentType"], "POS Invoice")
		self.assertEqual(agent["payload"]["sha256"], job["payload"]["sha256"])
		self.assertTrue(agent["printTicket"])

		TicketAndContractTests.store_job(job)
		updated = TicketAndContractTests.update_job_status(job["job_id"], self.STATUS_SENT)
		self.assertEqual(updated["status"], self.STATUS_SENT)
		self.assertFalse(updated["paper_confirmed"])

	def test_expired_ticket_rejected(self):
		job = TicketAndContractTests.build_print_job(
			doctype="POS Invoice",
			docname="POS-TEST-2",
			job_type=self.JOB_TYPE_RECEIPT,
			device_id="device-2",
		)
		ticket = TicketAndContractTests.issue_print_ticket(
			site_id=job["site_id"],
			device_id=job["device_id"],
			job_id=job["job_id"],
			job_type=job["job_type"],
			document_type=job["document_type"],
			document_name=job["document_name"],
			station_id=job["station_id"],
			printer_id=job["printer_id"],
			payload_sha256=job["payload"]["sha256"],
			ttl_seconds=1,
		)
		ok, reason = TicketAndContractTests.verify_print_ticket_local(
			ticket,
			job=job,
			public_key_hex=self.public_key_hex,
			now=int(time.time()) + 120,
		)
		self.assertFalse(ok)
		self.assertEqual(reason, "expired")


class AssertPrintableTests(unittest.TestCase):
	@classmethod
	def setUpClass(cls):
		cls.frappe = _install_frappe()
		cls.frappe.db.exists.return_value = False
		from nozom_pos.printing.contract import assert_document_printable

		cls.assert_document_printable = assert_document_printable

	def test_missing_document_blocked(self):
		with self.assertRaises(Exception):
			self.assert_document_printable("POS Invoice", "NOZOM-PRINT-DOES-NOT-EXIST")



if __name__ == "__main__":
	unittest.main()

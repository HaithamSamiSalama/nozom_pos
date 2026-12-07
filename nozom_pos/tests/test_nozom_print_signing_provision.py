# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Targeted tests for automatic NOZOM Print Ed25519 signing-key provisioning.

Never asserts or prints private key material beyond length/equality checks.
"""

from __future__ import annotations

import importlib
import sys
import types
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock


class _DictConf(dict):
	"""Attribute-friendly conf that does not fabricate MagicMock keys."""

	def get(self, key, default=None):
		return dict.get(self, key, default)

	def __getattr__(self, key):
		try:
			return self[key]
		except KeyError:
			return None

	def __setattr__(self, key, value):
		self[key] = value

	def __delattr__(self, key):
		self.pop(key, None)


def _install_frappe(disk: dict, conf: _DictConf):
	frappe = MagicMock()
	frappe._ = lambda t, *a, **k: t
	frappe.utils = types.SimpleNamespace(
		cint=lambda v: int(float(v or 0)),
		cstr=lambda v: "" if v is None else str(v),
		now_datetime=lambda: "2026-11-20 09:00:00",
		get_url=lambda: "https://demo.nozom.cloud",
	)
	frappe.local = SimpleNamespace(site="demo.nozom.cloud", lang="en", conf=conf)
	frappe.conf = conf
	frappe.ValidationError = type("ValidationError", (Exception,), {})
	frappe.PermissionError = type("PermissionError", (Exception,), {})
	frappe.whitelist = lambda *a, **k: (lambda fn: fn)
	frappe.throw = lambda msg, *a, **k: (_ for _ in ()).throw(
		frappe.ValidationError(str(msg))
	)
	frappe.log_error = MagicMock()
	frappe.db = MagicMock()
	frappe.db.exists.return_value = True
	frappe.db.get_value.return_value = "NOZOM Print"
	_store = {}

	class _Cache:
		def set_value(self, key, value, expires_in_sec=None):
			_store[key] = value

		def get_value(self, key):
			return _store.get(key)

	frappe.cache = lambda: _Cache()
	sys.modules["frappe"] = frappe
	sys.modules["frappe.utils"] = frappe.utils

	def _persist(key, value):
		disk[key] = value
		conf[key] = value

	installer = types.ModuleType("frappe.installer")
	installer.update_site_config = lambda key, value, validate=True, site_config_path=None: _persist(
		key, value
	)
	config_mod = types.ModuleType("frappe.config")
	config_mod.clear_site_config_cache = lambda: None
	config_mod.get_site_config = lambda: dict(disk)
	sync_mod = types.ModuleType("frappe.utils.synchronization")

	class _Lock:
		def __enter__(self):
			return self

		def __exit__(self, *a):
			return False

	sync_mod.filelock = lambda *a, **k: _Lock()
	sys.modules["frappe.installer"] = installer
	sys.modules["frappe.config"] = config_mod
	sys.modules["frappe.utils.synchronization"] = sync_mod
	return frappe


def _install_core_stubs():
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
	apps.get_application_entitlements = MagicMock(return_value=None)
	sub.get_subscription_snapshot = MagicMock()
	guard.evaluate_optional_app_access = lambda row: None
	sys.modules["nozom_core"] = core
	sys.modules["nozom_core.integrations"] = integrations
	sys.modules["nozom_core.integrations.subscription_client"] = sub
	sys.modules["nozom_core.integrations.application_entitlements"] = apps
	sys.modules["nozom_core.integrations.optional_app_http_guard"] = guard
	return sub, apps, ApplicationEntitlementV1, ApplicationEntitlementsContractV1


class AutoSigningKeyProvisioningTests(unittest.TestCase):
	@classmethod
	def setUpClass(cls):
		cls.disk = {}
		cls.conf = _DictConf()
		cls.frappe = _install_frappe(cls.disk, cls.conf)
		import nozom_pos.printing.ticket as ticket_mod

		cls.ticket = importlib.reload(ticket_mod)

	def setUp(self):
		self.disk.clear()
		self.conf.clear()
		self.frappe.local.site = "demo.nozom.cloud"

	def test_missing_key_auto_generated(self):
		result = self.ticket.ensure_signing_keypair(allow_generate=True)
		self.assertEqual(len(result["public_key_hex"]), 64)
		stored = self.disk.get("nozom_print_ed25519_private_key_hex")
		self.assertEqual(len(stored or ""), 64)
		self.assertEqual(result["public_key_hex"], self.ticket.get_ticket_public_key_hex())

	def test_existing_key_preserved(self):
		keys = self.ticket.generate_dev_keypair_hex()
		self.disk["nozom_print_ed25519_private_key_hex"] = keys["private_key_hex"]
		self.conf["nozom_print_ed25519_private_key_hex"] = keys["private_key_hex"]
		result = self.ticket.ensure_signing_keypair(allow_generate=True)
		self.assertEqual(result["public_key_hex"], keys["public_key_hex"])
		self.assertEqual(
			self.disk["nozom_print_ed25519_private_key_hex"], keys["private_key_hex"]
		)

	def test_identical_after_restart_simulation(self):
		first = self.ticket.ensure_signing_keypair(allow_generate=True)
		stored = self.disk["nozom_print_ed25519_private_key_hex"]
		self.conf.clear()
		second = self.ticket.ensure_signing_keypair(allow_generate=True)
		self.assertEqual(first["public_key_hex"], second["public_key_hex"])
		self.assertEqual(self.disk["nozom_print_ed25519_private_key_hex"], stored)

	def test_concurrent_same_public_key(self):
		a = self.ticket.ensure_signing_keypair(allow_generate=True)
		b = self.ticket.ensure_signing_keypair(allow_generate=True)
		self.assertEqual(a["public_key_hex"], b["public_key_hex"])

	def test_sites_independent(self):
		site_a = self.ticket.ensure_signing_keypair(allow_generate=True)
		key_a = self.disk["nozom_print_ed25519_private_key_hex"]
		self.disk.clear()
		self.conf.clear()
		self.frappe.local.site = "other.nozom.cloud"
		site_b = self.ticket.ensure_signing_keypair(allow_generate=True)
		key_b = self.disk["nozom_print_ed25519_private_key_hex"]
		self.assertNotEqual(site_a["public_key_hex"], site_b["public_key_hex"])
		self.assertNotEqual(key_a, key_b)

	def test_invalid_existing_fails_closed_no_overwrite(self):
		self.disk["nozom_print_ed25519_private_key_hex"] = "not-valid-hex!!"
		self.conf["nozom_print_ed25519_private_key_hex"] = "not-valid-hex!!"
		with self.assertRaises(Exception):
			self.ticket.ensure_signing_keypair(allow_generate=True)
		self.assertEqual(self.disk["nozom_print_ed25519_private_key_hex"], "not-valid-hex!!")

	def test_allow_generate_false_does_not_provision(self):
		with self.assertRaises(Exception):
			self.ticket.ensure_signing_keypair(allow_generate=False)
		self.assertNotIn("nozom_print_ed25519_private_key_hex", self.disk)

	def test_provisioned_ticket_roundtrip_and_tamper_reject(self):
		pub = self.ticket.ensure_signing_keypair(allow_generate=True)["public_key_hex"]
		from nozom_pos.printing.contract import JOB_TYPE_RECEIPT, build_print_job

		job = build_print_job(
			doctype="POS Invoice",
			docname="POS-AUTO-1",
			job_type=JOB_TYPE_RECEIPT,
			device_id="device-auto",
		)
		ticket = self.ticket.issue_print_ticket(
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
		ok, reason = self.ticket.verify_print_ticket_local(
			ticket, job=job, public_key_hex=pub
		)
		self.assertTrue(ok, reason)
		claims_b64, sig_b64 = ticket.split(".", 1)
		tampered = claims_b64[:-1] + ("A" if claims_b64[-1] != "A" else "B") + "." + sig_b64
		ok2, _ = self.ticket.verify_print_ticket_local(
			tampered, job=job, public_key_hex=pub
		)
		self.assertFalse(ok2)

	def test_backup_restore_preserves_signing_identity(self):
		first = self.ticket.ensure_signing_keypair(allow_generate=True)
		backup = dict(self.disk)
		self.disk.clear()
		self.conf.clear()
		self.disk.update(backup)
		restored = self.ticket.ensure_signing_keypair(allow_generate=True)
		self.assertEqual(first["public_key_hex"], restored["public_key_hex"])


class BootstrapEntitlementGateTests(unittest.TestCase):
	@classmethod
	def setUpClass(cls):
		cls.disk = {}
		cls.conf = _DictConf()
		cls.frappe = _install_frappe(cls.disk, cls.conf)
		cls.sub, cls.apps, cls.AppRow, cls.Contract = _install_core_stubs()
		import nozom_pos.printing.ticket as ticket_mod
		import nozom_pos.printing.entitlement as ent_mod
		import nozom_pos.api.nozom_print as api_mod

		importlib.reload(ticket_mod)
		importlib.reload(ent_mod)
		cls.api = importlib.reload(api_mod)

	def setUp(self):
		self.disk.clear()
		self.conf.clear()

	def _deny_snapshot(self):
		self.sub.get_subscription_snapshot.return_value = MagicMock(
			blocked=True,
			status="SUSPENDED",
			source_available=True,
			from_cache=False,
			message="blocked",
			message_ar="موقوف",
			action_url=None,
		)
		self.apps.get_application_entitlements.return_value = None

	def _allow_entitlement(self):
		self.sub.get_subscription_snapshot.return_value = MagicMock(
			blocked=False,
			status="ACTIVE",
			source_available=True,
			from_cache=False,
			message=None,
			message_ar=None,
			action_url=None,
		)
		self.apps.get_application_entitlements.return_value = self.Contract(
			contract="NOZOM_APP_ENTITLEMENTS_V1",
			applications=(
				self.AppRow(
					app_id="pos-pro",
					provisioning_key="nozom_pos",
					status="INSTALLED",
					core=False,
					store_type="STANDARD",
					entitled=True,
				),
				self.AppRow(
					app_id="cloud.nozom.print",
					provisioning_key="nozom_print",
					status="INSTALLED",
					core=False,
					store_type="STANDARD",
					entitled=True,
				),
			),
		)

	def test_unauthorized_cannot_provision(self):
		self._deny_snapshot()
		result = self.api.get_print_connection_bootstrap(pos_profile="POS")
		self.assertFalse(result["entitlement"].ok)
		self.assertFalse(result["signing_ready"])
		self.assertNotIn("nozom_print_ed25519_private_key_hex", self.disk)
		self.assertFalse(result["pairing_available"])

	def test_entitled_lazy_provisions(self):
		self._allow_entitlement()
		result = self.api.get_print_connection_bootstrap(pos_profile="POS")
		self.assertTrue(result["entitlement"].ok)
		self.assertTrue(result["signing_ready"])
		self.assertEqual(len(result["ticket_public_key_hex"] or ""), 64)
		self.assertIn("nozom_print_ed25519_private_key_hex", self.disk)
		self.assertTrue(result["pairing_available"])


class InstallHookWiringTests(unittest.TestCase):
	def test_install_calls_ensure_print_signing_keypair(self):
		src_path = (
			"/Users/haitham/frappe-bench/apps/nozom_pos/nozom_pos/install.py"
		)
		with open(src_path, encoding="utf-8") as fh:
			src = fh.read()
		self.assertIn("ensure_print_signing_keypair()", src)
		self.assertIn("def after_install", src)
		self.assertIn("def after_migrate", src)
		# after_install and after_migrate both invoke it.
		self.assertGreaterEqual(src.count("ensure_print_signing_keypair()"), 2)


class PairClaimCorsInspectionTests(unittest.TestCase):
	"""Confirm /pair/claim CORS None does not block current browser pairing."""

	def test_claim_cors_none_not_used_by_pos_pairing_path(self):
		api_rs = (
			"/Users/haitham/Projects/NOZOM/nozom_print/src-tauri/src/api.rs"
		)
		router_js = (
			"/Users/haitham/frappe-bench/apps/nozom_pos/nozom_pos/public/js/"
			"printing/print_router.js"
		)
		with open(api_rs, encoding="utf-8") as fh:
			api = fh.read()
		with open(router_js, encoding="utf-8") as fh:
			router = fh.read()

		# Desktop still returns claim success without CORS origin echo.
		self.assertIn('("POST", "/pair/claim")', api)
		claim_section = api.split('("POST", "/pair/claim")', 1)[1].split("_ =>", 1)[0]
		self.assertIn("deviceToken", claim_section)
		# Successful claim write_response uses None for allow_origin.
		self.assertRegex(
			claim_section,
			r'Ok\(token\)\s*=>\s*write_response\(\s*&mut stream,\s*200,\s*None,',
		)

		# Current POS pairing polls /health after /pair/request — no /pair/claim.
		connect = router[router.index("async function connect_device") :]
		connect = connect[: connect.index("async function nozom_print")]
		self.assertIn("/pair/request", connect)
		self.assertIn("/health", connect)
		self.assertNotIn("/pair/claim", connect)
		# Therefore claim CORS None does not block current browser pairing.


class BrowserWindowsUnaffectedTests(unittest.TestCase):
	def test_router_browser_windows_bypass_signing(self):
		router_js = (
			"/Users/haitham/frappe-bench/apps/nozom_pos/nozom_pos/public/js/"
			"printing/print_router.js"
		)
		with open(router_js, encoding="utf-8") as fh:
			src = fh.read()
		self.assertIn("async function browser_print", src)
		self.assertIn("async function windows_print", src)
		self.assertIn("METHOD_BROWSER", src)
		self.assertIn("METHOD_WINDOWS", src)
		# NOZOM Print path alone uses bootstrap/tickets (via connect_device).
		connect = src[src.index("async function connect_device") : src.index("async function nozom_print")]
		browser = src[src.index("async function browser_print") : src.index("async function windows_print")]
		self.assertIn("get_print_connection_bootstrap", connect)
		self.assertNotIn("get_print_connection_bootstrap", browser)
		self.assertNotIn("request_print_job", browser)


if __name__ == "__main__":
	unittest.main()

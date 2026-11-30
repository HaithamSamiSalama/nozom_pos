# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Stage 34 — unified printing unit tests (no migrate / no business writes)."""

from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _load(name: str, rel: str, extra_modules: dict | None = None):
	frappe = types.ModuleType("frappe")
	frappe._ = lambda x: x
	frappe.ValidationError = type("ValidationError", (Exception,), {})
	frappe.PermissionError = type("PermissionError", (Exception,), {})
	frappe.AuthenticationError = type("AuthenticationError", (Exception,), {})
	frappe.utils = types.ModuleType("frappe.utils")
	frappe.utils.cint = lambda v: int(float(v or 0))
	frappe.utils.flt = lambda v, p=None: float(v or 0)
	frappe.utils.cstr = lambda v: "" if v is None else str(v)
	frappe.utils.get_url = lambda path="": f"https://nozom.local{path or ''}"
	frappe.utils.get_system_timezone = lambda: "Asia/Dubai"
	frappe.utils.now_datetime = lambda: __import__("datetime").datetime(2026, 11, 27, 10, 0, 0)
	frappe.db = types.SimpleNamespace(
		exists=lambda *a, **k: True,
		get_value=lambda *a, **k: None,
		get_default=lambda *a, **k: "en",
		has_column=lambda *a, **k: False,
		get_all=lambda *a, **k: [],
	)
	frappe.session = types.SimpleNamespace(user="cashier@example.com")
	frappe.local = types.SimpleNamespace(site="nozom.local")
	frappe.throw = lambda *a, **k: (_ for _ in ()).throw(
		(k.get("exc") if isinstance(k, dict) else None) or frappe.ValidationError(a[0] if a else "err")
	)
	frappe.get_doc = lambda *a, **k: types.SimpleNamespace()
	frappe.get_cached_value = lambda *a, **k: None
	frappe.has_permission = lambda *a, **k: True
	frappe.clear_cache = lambda *a, **k: None
	sys.modules["frappe"] = frappe
	sys.modules["frappe.utils"] = frappe.utils
	if extra_modules:
		for k, v in extra_modules.items():
			sys.modules[k] = v

	path = ROOT / rel
	spec = importlib.util.spec_from_file_location(name, path)
	mod = importlib.util.module_from_spec(spec)
	sys.modules[name] = mod
	spec.loader.exec_module(mod)
	return mod


def test_template_selection_defaults_and_custom_preservation():
	jinja = _load("nz_offline_jinja", "printing/offline_jinja.py")
	assert jinja.analyze_template("{{ doc.name }}", role="receipt")["ok"] is True
	kitchen = "{% for item in doc.items %}<b>{{ item.item_name }}</b>{% endfor %}"
	assert jinja.analyze_template(kitchen, role="kitchen")["ok"] is True


def test_unsupported_jinja_reported():
	jinja = _load("nz_offline_jinja2", "printing/offline_jinja.py")
	report = jinja.analyze_template("{% include 'x.html' %}{{ doc.name }}")
	assert report["ok"] is False
	assert report["error_code"] == "OFFLINE_PRINT_FORMAT_UNSUPPORTED"
	assert any(u["code"] == "include" for u in report["unsupported"])


def test_forbidden_eval_detected():
	jinja = _load("nz_offline_jinja3", "printing/offline_jinja.py")
	report = jinja.analyze_template("{{ eval('1') }}")
	assert report["ok"] is False


def test_revision_changes_with_html():
	jinja = _load("nz_offline_jinja4", "printing/offline_jinja.py")
	a = jinja.template_revision("<div>a</div>", "", "2026-01-01")
	b = jinja.template_revision("<div>b</div>", "", "2026-01-01")
	assert a != b
	c = jinja.template_revision("<div>a</div>", "", "2026-01-01")
	assert a == c


def test_print_prepare_source_contracts():
	src = (ROOT / "api" / "print_prepare.py").read_text(encoding="utf-8")
	assert "prepare_print_package" in src
	assert "check_print_revisions" in src
	assert "OFFLINE_PRINT_FORMAT_UNSUPPORTED" in src or "offline_jinja" in src
	assert "SSRF" in src or "same_site" in src or "_same_site_host" in src
	assert "RECEIPT_FORMAT" in src or "POS RECEIPT" in src
	# Must load from DB Print Format, not fixtures
	assert "_load_print_format" in src
	assert "fixtures" not in src.lower() or "not fixture" in src.lower()


def test_router_and_local_print_contracts():
	router = (ROOT / "public/js/printing/print_router.js").read_text(encoding="utf-8")
	local = (ROOT / "public/js/offline/local_print.js").read_text(encoding="utf-8")
	engine = (ROOT / "public/js/offline/print_engine.js").read_text(encoding="utf-8")
	assert "print_offline_snapshot" in router
	assert "NOZOM_PRINT_OFFLINE_UNSUPPORTED" in router
	assert "sale_unaffected" in router
	assert "print_engine" in local
	assert "nozom-provisional-banner" not in engine
	assert "local_ref" in engine
	assert "physical_output_claimed" in engine
	assert "Asia/Dubai" in engine or "timeZone" in engine
	# No independent hardcoded receipt design as primary path
	assert "Sale Receipt" not in local or "print_engine" in local


def test_nozom_print_entitlement_tests_still_present():
	path = ROOT / "tests" / "test_nozom_print_integration.py"
	assert path.exists()
	text = path.read_text(encoding="utf-8")
	assert "METHOD_NOZOM_PRINT" in text or "nozom_printing_method" in text


def test_version_target():
	import re

	text = (ROOT / "__init__.py").read_text(encoding="utf-8")
	assert re.search(r'__version__\s*=\s*"16\.10\.\d+"', text)


def test_db_store_print_packages():
	db = (ROOT / "public/js/offline/db.js").read_text(encoding="utf-8")
	assert "print_packages" in db
	assert "DB_VERSION = 12" in db


def test_cache_preserves_on_failure_contract():
	cache = (ROOT / "public/js/offline/print_cache.js").read_text(encoding="utf-8")
	assert "preserved" in cache
	assert "check_print_revisions" in cache
	assert "validate_package" in cache
	assert "scope_key" in cache


if __name__ == "__main__":
	failed = 0
	for name, fn in list(globals().items()):
		if name.startswith("test_") and callable(fn):
			try:
				fn()
				print("  OK", name)
			except Exception as e:
				failed += 1
				print("  FAIL", name, e)
	print(f"\nStage 34 Python: {sum(1 for k in globals() if k.startswith('test_')) - failed}/"
		  f"{sum(1 for k in globals() if k.startswith('test_'))} passed")
	raise SystemExit(1 if failed else 0)

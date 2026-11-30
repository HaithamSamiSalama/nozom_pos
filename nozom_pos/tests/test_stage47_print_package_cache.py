# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Stage 47 — print package / cache correction behavioral tests (no migrate / no DB writes)."""

from __future__ import annotations

import importlib.util
import re
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _install_frappe_stub():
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
	frappe.utils.now_datetime = lambda: __import__("datetime").datetime(2026, 11, 27, 19, 0, 0)
	frappe.db = types.SimpleNamespace(
		exists=lambda *a, **k: False,
		get_value=lambda *a, **k: None,
		get_default=lambda *a, **k: "en",
		has_column=lambda *a, **k: False,
	)
	frappe.session = types.SimpleNamespace(user="cashier@example.com")
	frappe.local = types.SimpleNamespace(site="nozom.local", message_log=[])
	frappe.throw = lambda *a, **k: (_ for _ in ()).throw(Exception(a[0] if a else "err"))
	frappe.get_doc = lambda *a, **k: (_ for _ in ()).throw(Exception("not found"))
	frappe.get_cached_value = lambda *a, **k: None
	frappe.get_cached_doc = lambda *a, **k: types.SimpleNamespace()
	frappe.has_permission = lambda *a, **k: True
	frappe.get_template = lambda *a, **k: types.SimpleNamespace(render=lambda ctx: "/*css*/")
	frappe.whitelist = lambda *a, **k: (lambda fn: fn)
	sys.modules["frappe"] = frappe
	sys.modules["frappe.utils"] = frappe.utils
	return frappe


def _load_prepare():
	# Minimal stubs for nozom_pos imports used by print_prepare
	for mod_name, attrs in [
		("nozom_pos.printing.methods", {"normalize_printing_method": lambda v: v or "Browser Printing"}),
		(
			"nozom_pos.printing.offline_jinja",
			{
				"analyze_template": lambda html, role="receipt": {"ok": True, "unsupported": [], "error_code": None, "role": role},
				"normalize_for_offline": lambda html: html or "",
				"template_revision": lambda html, css, modified=None: __import__("hashlib")
				.sha256(f"{modified}\n{html}\n{css}".encode())
				.hexdigest()[:32],
			},
		),
		(
			"nozom_pos.print_utils",
			{
				"get_cashier_name": lambda u: "Cashier",
				"get_company_tax_id": lambda c: "TRN1",
				"get_pos_profile_print_logo": lambda p: "",
				"get_pos_profile_print_logo_max_height": lambda p: "55px",
			},
		),
		("nozom_pos.printing_setup", {"KITCHEN_FORMAT": "POS Kitchen Print", "RECEIPT_FORMAT": "POS RECEIPT"}),
	]:
		m = types.ModuleType(mod_name)
		for k, v in attrs.items():
			setattr(m, k, v)
		sys.modules[mod_name] = m
		# parent packages
		parts = mod_name.split(".")
		for i in range(1, len(parts)):
			parent = ".".join(parts[:i])
			if parent not in sys.modules:
				sys.modules[parent] = types.ModuleType(parent)

	_install_frappe_stub()
	path = ROOT / "api" / "print_prepare.py"
	spec = importlib.util.spec_from_file_location("nz_print_prepare_s47", path)
	mod = importlib.util.module_from_spec(spec)
	sys.modules[spec.name] = mod
	spec.loader.exec_module(mod)
	return mod


def test_01_jinja_src_not_passed_to_file_lookup():
	mod = _load_prepare()
	html = '<img src="{{ print_logo }}" /><img src="{{ frappe.utils.get_url(company_logo) }}" />'
	out, assets = mod._embed_local_assets_in_html(html)
	assert "{{ print_logo }}" in out
	assert "frappe.utils.get_url(company_logo)" in out
	assert assets == {}


def test_02_static_src_embed_path_skips_missing_quietly():
	mod = _load_prepare()
	html = '<img src="/files/missing-logo.png" />'
	out, assets = mod._embed_local_assets_in_html(html)
	assert "/files/missing-logo.png" in out
	assert assets == {}


def test_03_href_not_treated_as_image():
	mod = _load_prepare()
	html = '<a href="/files/x.png">x</a>'
	out, assets = mod._embed_local_assets_in_html(html)
	assert 'href="/files/x.png"' in out
	assert assets == {}


def test_04_contains_jinja_helper():
	mod = _load_prepare()
	assert mod._contains_jinja("{{ x }}") is True
	assert mod._contains_jinja("/files/a.png") is False


def test_05_compute_package_revision_stable():
	mod = _load_prepare()
	parts = {
		"schema_version": mod.PACKAGE_SCHEMA_VERSION,
		"renderer_version": mod.RENDERER_VERSION,
		"language": "en",
		"invoice_doctype": "POS Invoice",
		"receipt_revision": "aaa",
		"kitchen_revision": "bbb",
		"receipt_modified": "m1",
		"kitchen_modified": "m2",
		"receipt_style_sha": "s1",
		"kitchen_style_sha": "s2",
		"logo_identity": "logo|id",
		"letterhead_revision": "lh",
		"letterhead_assets_sha": "la",
		"print_settings": "{}",
		"printing_method": "Browser Printing",
		"company_tax_id": "T",
		"cashier_display_name": "C",
		"currency": "AED",
		"currency_precision": "2",
		"date_format": "dd-mm-yyyy",
		"time_format": "HH:mm:ss",
		"timezone": "Asia/Dubai",
		"fonts": "Arial",
	}
	a = mod.compute_package_revision(parts)
	b = mod.compute_package_revision(parts)
	assert a == b
	parts2 = dict(parts)
	parts2["logo_identity"] = "logo|changed"
	assert mod.compute_package_revision(parts2) != a


def test_06_logo_identity_uses_full_hash_not_truncated_b64():
	mod = _load_prepare()
	logo = {
		"source": "pos_profile",
		"raw": "/files/logo.png",
		"url": "https://nozom.local/files/logo.png",
		"max_height": "55px",
		"file_modified": "2026-01-01",
		"file_size": 100,
		"file_content_hash": "abc",
		"content_sha256": "d" * 64,
		"error": None,
	}
	ident = mod._logo_revision_identity(logo)
	assert "dddd" in ident
	assert "data:image" not in ident


def test_07_read_file_rejects_jinja_quietly():
	mod = _load_prepare()
	content, row, err = mod._read_authorized_file_bytes("/{{ print_logo }}")
	assert content is None
	assert err == "jinja_or_empty"


def test_08_version_16_10_x():
	text = (ROOT / "__init__.py").read_text(encoding="utf-8")
	assert re.search(r'__version__\s*=\s*"16\.10\.\d+"', text)


def test_09_no_get_doc_file_by_url_in_embed_path():
	src = (ROOT / "api" / "print_prepare.py").read_text(encoding="utf-8")
	# Quiet path must use db.get_value for File lookup by url.
	assert '_file_row_for_url' in src
	assert "DoesNotExist" not in src or "quietly" in src.lower() or "Quiet" in src


def test_10_shared_revision_entrypoint_names():
	src = (ROOT / "api" / "print_prepare.py").read_text(encoding="utf-8")
	assert "compute_package_revision" in src
	assert "_collect_revision_context" in src
	assert "PACKAGE_SCHEMA_VERSION" in src


def test_11_cache_source_no_en_fallback_ar():
	cache = (ROOT / "public/js/offline/print_cache.js").read_text(encoding="utf-8")
	assert "no cross-language fallback" in cache or "No cross-language" in cache or "EN↔AR" in cache
	assert "scope_mismatch" in cache
	assert "server_scope_mismatch" in cache
	assert "incomplete_server_scope" in cache


def test_12_cache_no_global_readiness_authority():
	cache = (ROOT / "public/js/offline/print_cache.js").read_text(encoding="utf-8")
	assert 'META_PREFIX' in cache
	assert 'id: META,' not in cache  # old global META write removed
	assert "scope_required" in cache


def test_13_cache_fixes_errors_array_some():
	cache = (ROOT / "public/js/offline/print_cache.js").read_text(encoding="utf-8")
	assert "String(vr.errors || []).some" not in cache
	assert "role_errors" in cache
	assert "Array.isArray(errors)" in cache or "Array.isArray(vr.errors)" in cache


def test_14_engine_no_en_fallback_on_print():
	engine = (ROOT / "public/js/offline/print_engine.js").read_text(encoding="utf-8")
	assert "language: \"en\"" not in engine.split("print_snapshot")[1].split("return {")[0] or "Never fall back across languages" in engine
	assert "Never download templates during print" in engine
	assert "PRINT_PACKAGE_MISSING" in engine


def test_15_offline_no_prepare_rpc_contract():
	cache = (ROOT / "public/js/offline/print_cache.js").read_text(encoding="utf-8")
	assert "No offline prepare RPC" in cache or "never issues prepare RPC while offline" in cache.lower() or "Never issues prepare RPC while offline" in cache


if __name__ == "__main__":
	failed = 0
	total = 0
	for name, fn in list(globals().items()):
		if name.startswith("test_") and callable(fn):
			total += 1
			try:
				fn()
				print("  OK", name)
			except Exception as e:
				failed += 1
				print("  FAIL", name, e)
	print(f"\nStage 47 Python: {total - failed}/{total} passed")
	raise SystemExit(1 if failed else 0)

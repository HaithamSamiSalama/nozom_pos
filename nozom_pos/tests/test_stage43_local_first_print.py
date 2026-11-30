# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Stage 43 — local-first unified print format contracts (no migrate / no DB writes)."""

from __future__ import annotations

import importlib.util
import re
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _load_offline_jinja():
	path = ROOT / "printing" / "offline_jinja.py"
	spec = importlib.util.spec_from_file_location("nz_offline_jinja_s43", path)
	mod = importlib.util.module_from_spec(spec)
	sys.modules[spec.name] = mod
	spec.loader.exec_module(mod)
	return mod


def test_prepare_source_complete_package():
	src = (ROOT / "api" / "print_prepare.py").read_text(encoding="utf-8")
	for needle in [
		"prepare_print_packages",
		"BILINGUAL_LANGS",
		"_render_printview_style",
		"_strip_remote_imports",
		"_letterhead_bundle",
		"_embed_local_assets_in_html",
		"package_revision",
		"get_invoice_print_snapshot",
		"check_print_revisions",
		"_load_print_format",
	]:
		assert needle in src, needle
	# Must not load fixtures as authority
	assert "fixtures/print_format" not in src


def test_jinja_compat_allows_address_helper():
	jinja = _load_offline_jinja()
	html = '{% set addr_body = format_address_plain(doc.address_display or doc.shipping_address, "، ") %}'
	report = jinja.analyze_template(html, role="receipt")
	assert report["ok"] is True


def test_forbidden_still_fail_closed():
	jinja = _load_offline_jinja()
	report = jinja.analyze_template("{% include 'x.html' %}{{ frappe.get_doc('x') }}")
	assert report["ok"] is False
	assert report["error_code"] == "OFFLINE_PRINT_FORMAT_UNSUPPORTED"


def test_router_local_pipeline_contracts():
	router = (ROOT / "public/js/printing/print_router.js").read_text(encoding="utf-8")
	assert "local_pipeline_print" in router
	assert "METHOD_NOZOM_PRINT" in router
	assert "NOZOM_PRINT_OFFLINE_UNSUPPORTED" in router
	assert "get_invoice_print_snapshot" in router


def test_cache_bilingual_and_reconnect():
	cache = (ROOT / "public/js/offline/print_cache.js").read_text(encoding="utf-8")
	assert "prepare_print_packages" in cache
	assert "on_reconnect" in cache
	assert "unauthorized" in cache
	assert "validate_render" in cache or "render_validated" in cache


def test_no_print_formats_button():
	status = (ROOT / "public/js/offline/status_ui.js").read_text(encoding="utf-8")
	assert "Print Formats" not in status
	assert "refresh_print_formats" not in status


def test_engine_parity_shell():
	engine = (ROOT / "public/js/offline/print_engine.js").read_text(encoding="utf-8")
	assert "nozom-printview-style" in engine
	assert "validate_render" in engine
	assert "letterhead_html" in engine
	assert "layout_direction" in engine


def test_version_16_10_x():
	text = (ROOT / "__init__.py").read_text(encoding="utf-8")
	assert re.search(r'__version__\s*=\s*"16\.10\.\d+"', text)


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
	print(f"\nStage 43 Python: {total - failed}/{total} passed")
	raise SystemExit(1 if failed else 0)

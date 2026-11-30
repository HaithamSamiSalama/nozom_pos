"""Stage 09 — memory catalog / integrity source contracts (standalone)."""

from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CATALOG_API = ROOT / "api" / "catalog.py"
INIT = ROOT / "__init__.py"
MEMORY_JS = ROOT / "public" / "js" / "offline" / "memory_catalog.js"
SNAPSHOT_JS = ROOT / "public" / "js" / "offline" / "catalog_snapshot.js"
CACHE_JS = ROOT / "public" / "js" / "offline" / "catalog_cache.js"
PRELOAD_JS = ROOT / "public" / "js" / "offline" / "preload.js"
SELECTOR_JS = ROOT / "public" / "js" / "pos_item_selector.js"
BUNDLE_JS = ROOT / "public" / "js" / "nozom_pos.bundle.js"
DB_JS = ROOT / "public" / "js" / "offline" / "db.js"
HARNESS = ROOT / "tests" / "test_catalog_idb_harness.html"


def _load_catalog_module():
	if "frappe" not in sys.modules:
		frappe = types.ModuleType("frappe")

		def _cint(v):
			try:
				return int(v)
			except Exception:
				return 0

		def _flt(v):
			try:
				return float(v)
			except Exception:
				return 0.0

		frappe.utils = types.SimpleNamespace(
			cint=_cint, flt=_flt, now_datetime=lambda: "now", today=lambda: "2026-01-01"
		)
		frappe._ = lambda x: x
		frappe.whitelist = lambda *a, **k: (lambda fn: fn)
		frappe.PermissionError = type("PermissionError", (Exception,), {})
		frappe.DoesNotExistError = type("DoesNotExistError", (Exception,), {})
		frappe.local = types.SimpleNamespace(site="test.site")
		frappe.session = types.SimpleNamespace(user="tester@example.com")
		frappe.db = types.SimpleNamespace(
			exists=lambda *a, **k: True,
			sql=lambda *a, **k: [["", "", "", 0]],
		)
		frappe.get_cached_doc = lambda *a, **k: None
		frappe.get_all = lambda *a, **k: []
		frappe.throw = lambda *a, **k: (_ for _ in ()).throw(
			Exception(str(a[0]) if a else "throw")
		)
		frappe.has_permission = lambda *a, **k: True
		frappe.only_has_select_perm = lambda *a, **k: False
		sys.modules["frappe"] = frappe
		sys.modules["frappe.utils"] = frappe.utils
		up = types.ModuleType("frappe.core.doctype.user_permission.user_permission")
		up.get_permitted_documents = lambda doctype: []
		sys.modules["frappe.core"] = types.ModuleType("frappe.core")
		sys.modules["frappe.core.doctype"] = types.ModuleType("frappe.core.doctype")
		sys.modules["frappe.core.doctype.user_permission"] = types.ModuleType(
			"frappe.core.doctype.user_permission"
		)
		sys.modules["frappe.core.doctype.user_permission.user_permission"] = up

	if "erpnext" not in sys.modules:
		erpnext = types.ModuleType("erpnext")
		sys.modules["erpnext"] = erpnext
		pos_profile = types.ModuleType("erpnext.accounts.doctype.pos_profile.pos_profile")
		pos_profile.get_item_groups = lambda pos_profile: []
		pos_profile.get_child_nodes = lambda group_type, root: []
		pos_profile.get_permitted_nodes = lambda group_type: []
		sys.modules["erpnext.accounts"] = types.ModuleType("erpnext.accounts")
		sys.modules["erpnext.accounts.doctype"] = types.ModuleType("erpnext.accounts.doctype")
		sys.modules["erpnext.accounts.doctype.pos_profile"] = types.ModuleType(
			"erpnext.accounts.doctype.pos_profile"
		)
		sys.modules["erpnext.accounts.doctype.pos_profile.pos_profile"] = pos_profile
		sys.modules["erpnext.stock"] = types.ModuleType("erpnext.stock")
		sys.modules["erpnext.stock.get_item_details"] = types.ModuleType(
			"erpnext.stock.get_item_details"
		)
		sys.modules["erpnext.stock.get_item_details"].get_conversion_factor = lambda *a, **k: {
			"conversion_factor": 12
		}

	name = "nozom_pos_api_catalog_stage09"
	sys.modules.pop(name, None)
	spec = importlib.util.spec_from_file_location(name, CATALOG_API)
	mod = importlib.util.module_from_spec(spec)
	sys.modules[name] = mod
	spec.loader.exec_module(mod)
	return mod


def test_scope_key_js_python_compatible_shape():
	mod = _load_catalog_module()
	key = mod.build_scope_key(
		site="s", user="u", company="c::x", pos_profile="p", warehouse="w", price_list="pl"
	)
	assert key.startswith("v1!")
	assert "::" not in key.split("!", 1)[0]
	other = mod.build_scope_key(
		site="s", user="u", company="c", pos_profile="x", warehouse="w", price_list="pl"
	)
	assert key != other


def test_revision_includes_permission_and_effective_date_helpers():
	mod = _load_catalog_module()
	assert hasattr(mod, "_item_permission_sig")
	assert hasattr(mod, "_price_effective_sig")
	assert hasattr(mod, "_cached_revision")
	assert hasattr(mod, "validate_item_group_hierarchy")
	assert mod._item_permission_sig() == "*"


def test_max_modified_does_not_swallow():
	mod = _load_catalog_module()
	frappe = sys.modules["frappe"]

	def _boom(*a, **k):
		raise RuntimeError("db down")

	original = frappe.get_all
	frappe.get_all = _boom
	raised = False
	try:
		try:
			mod._max_modified("Item")
		except Exception:
			raised = True
		assert raised
	finally:
		frappe.get_all = original


def test_source_contracts_stage09():
	assert MEMORY_JS.exists()
	mem = MEMORY_JS.read_text(encoding="utf-8")
	assert "barcode_exact" in mem
	assert "descendant_groups" in mem
	assert "swap_from_rows" in mem
	assert "load_from_active_snapshot" in mem

	snap = SNAPSHOT_JS.read_text(encoding="utf-8")
	assert "activate_pointer_with_lease" in snap
	assert "assert_scope_identity_compatible" in snap
	assert '"v1"' in snap

	cache = CACHE_JS.read_text(encoding="utf-8")
	assert "Empty complete snapshot is authoritative" in cache
	assert "legacy_row_matches_scope" in cache
	assert "conversion_factor || 1" not in cache

	preload = PRELOAD_JS.read_text(encoding="utf-8")
	assert "ensure_memory_catalog" in preload
	assert "refresh_items_catalog" in preload

	selector = SELECTOR_JS.read_text(encoding="utf-8")
	assert "memory_catalog" in selector
	assert "apply_catalog_refresh_success" in selector
	assert "can_auto_add_item" in selector

	bundle = BUNDLE_JS.read_text(encoding="utf-8")
	assert "memory_catalog.js" in bundle

	db = DB_JS.read_text(encoding="utf-8")
	assert "onversionchange" in db
	assert "onblocked" in db

	assert HARNESS.exists()
	harness = HARNESS.read_text(encoding="utf-8")
	assert "nozom_pos_stage11_harness" in harness
	assert "catalog_snapshot.js" in harness
	assert "activate_snapshot" in harness
	assert "nozom_pos_offline" not in harness.split("DB_NAME = ", 1)[-1][:80]


def test_version_gate_allows_bump():
	src = INIT.read_text(encoding="utf-8")
	import re as _re; assert _re.search(r'__version__\s*=\s*"16\.10\.\d+"', src)


if __name__ == "__main__":
	failed = []
	for name, fn in list(globals().items()):
		if name.startswith("test_") and callable(fn):
			try:
				fn()
				print("PASS", name)
			except Exception as exc:
				failed.append((name, exc))
				print("FAIL", name, exc)
	total = len([n for n in globals() if n.startswith("test_")])
	print(f"{total - len(failed)}/{total} passed")
	raise SystemExit(1 if failed else 0)

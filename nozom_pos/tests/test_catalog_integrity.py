"""Stage 07 — catalog integrity contracts (standalone, no pytest)."""

from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CATALOG_API = ROOT / "api" / "catalog.py"
INIT = ROOT / "__init__.py"
DB_JS = ROOT / "public" / "js" / "offline" / "db.js"
SNAPSHOT_JS = ROOT / "public" / "js" / "offline" / "catalog_snapshot.js"
CACHE_JS = ROOT / "public" / "js" / "offline" / "catalog_cache.js"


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
		frappe.db = types.SimpleNamespace(exists=lambda *a, **k: True, sql=lambda *a, **k: [[0]])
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

	name = "nozom_pos_api_catalog_stage07"
	spec = importlib.util.spec_from_file_location(name, CATALOG_API)
	mod = importlib.util.module_from_spec(spec)
	sys.modules[name] = mod
	spec.loader.exec_module(mod)
	return mod


def test_revision_changes_when_content_changes_not_only_count():
	mod = _load_catalog_module()
	a = mod.build_revision_token(["2", "P", "PL", "unrestricted", "*", 100, "2026-01-01", "p1"])
	b = mod.build_revision_token(["2", "P", "PL", "unrestricted", "*", 100, "2026-01-02", "p1"])
	assert a != b


def test_price_list_authorization_rejects_foreign_list():
	mod = _load_catalog_module()
	profile = types.SimpleNamespace(name="POS", selling_price_list="Authorized PL", company="CO", warehouse="WH", applicable_for_users=[], hide_unavailable_items=0, modified="x")
	raised = False
	try:
		mod._resolve_authorized_price_list(profile, "Foreign PL")
	except Exception:
		raised = True
	assert raised


def test_price_selection_does_not_invent_missing_conversion():
	mod = _load_catalog_module()
	item = {
		"stock_uom": "Nos",
		"sales_uom": "Box",
		"conversion_factor": None,
		"conversion_missing": True,
	}
	prices = [{"uom": "Nos", "price_list_rate": 10, "currency": "AED", "batch_no": ""}]
	selected = mod.select_selling_uom_and_price(item, prices)
	assert selected["uom"] == "Box"
	assert selected["price_list_rate"] is None
	assert selected["conversion_missing"] is True


def test_restricted_empty_groups_not_unrestricted():
	mod = _load_catalog_module()
	# Empty permitted names => restricted empty hierarchy, not full tree.
	assert mod.filter_ancestor_groups(
		[{"name": "Food", "parent_item_group": "", "lft": 1, "rgt": 2}],
		set(),
	) == []


def test_scopes_match_helper():
	mod = _load_catalog_module()
	a = {"site": "s", "user": "u1", "company": "c", "pos_profile": "p", "warehouse": "w", "price_list": "pl"}
	b = dict(a)
	c = dict(a, user="u2")
	assert mod.scopes_match(a, b)
	assert not mod.scopes_match(a, c)


def test_source_contracts_stage07():
	api = CATALOG_API.read_text(encoding="utf-8")
	assert "get_catalog_manifest" in api
	assert "catalog_revision" in api
	assert "expected_revision" in api
	assert "_resolve_authorized_price_list" in api
	assert "item_prices" in api
	assert "conversion_missing" in api
	assert "resolve_item_group_filter" in api

	db = DB_JS.read_text(encoding="utf-8")
	assert "DB_VERSION =" in db
	assert "catalog_items" in db
	assert "with_stores" in db

	snap = SNAPSHOT_JS.read_text(encoding="utf-8")
	assert "active_snapshot_id" in snap
	assert "catalog_download" in snap
	assert "fencing_token" in snap
	assert "navigator.locks" in snap or "nav?.locks" in snap or "locks?.request" in snap
	assert "with_stores" in snap

	cache = CACHE_JS.read_text(encoding="utf-8")
	assert "_legacy_online" in cache
	assert '"legacy"' in cache and 'join("!")' in cache
	assert "cross-price-list" in cache or "No cross-price-list" in cache
	assert "catalog_items" not in cache.split("async function cache_items", 1)[1].split(
		"async function get_cached_item", 1
	)[0] or "_immutable" in cache


def test_version_target():
	import re as _re; assert _re.search(r'__version__\s*=\s*"16\.10\.\d+"', INIT.read_text(encoding="utf-8"))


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
	print(f"{len([n for n in globals() if n.startswith('test_')]) - len(failed)}/{len([n for n in globals() if n.startswith('test_')])} passed")
	raise SystemExit(1 if failed else 0)

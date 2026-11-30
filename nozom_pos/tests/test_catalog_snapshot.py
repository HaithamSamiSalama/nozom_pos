"""Stage 05 — catalog snapshot contracts (no DB writes, no pytest required)."""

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
PRELOAD_JS = ROOT / "public" / "js" / "offline" / "preload.js"
BUNDLE_JS = ROOT / "public" / "js" / "nozom_pos.bundle.js"


def _load_catalog_module():
	"""Load catalog.py with a minimal frappe stub so pure helpers are importable."""
	if "frappe" not in sys.modules:
		frappe = types.ModuleType("frappe")
		frappe.utils = types.SimpleNamespace(cint=int, flt=float, now_datetime=lambda: "now")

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

		frappe.utils.cint = _cint
		frappe.utils.flt = _flt
		frappe._ = lambda x: x
		frappe.Whitelist = lambda *a, **k: (lambda fn: fn)
		frappe.whitelist = lambda *a, **k: (lambda fn: fn)
		frappe.PermissionError = type("PermissionError", (Exception,), {})
		frappe.DoesNotExistError = type("DoesNotExistError", (Exception,), {})
		frappe.local = types.SimpleNamespace(site="test.site")
		frappe.session = types.SimpleNamespace(user="tester@example.com")
		frappe.db = types.SimpleNamespace()
		frappe.get_cached_doc = lambda *a, **k: None
		frappe.get_all = lambda *a, **k: []
		frappe.throw = lambda *a, **k: (_ for _ in ()).throw(Exception(a[0] if a else "throw"))
		frappe.has_permission = lambda *a, **k: True
		frappe.only_has_select_perm = lambda *a, **k: False
		sys.modules["frappe"] = frappe
		sys.modules["frappe.utils"] = frappe.utils

	# Always (re)install lightweight ERPNext stubs for standalone runs.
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
		"conversion_factor": 1
	}

	name = "nozom_pos_api_catalog_stage05"
	# Drop any previously failed partial import of the real module path.
	sys.modules.pop("nozom_pos.api.catalog", None)
	sys.modules.pop(name, None)
	spec = importlib.util.spec_from_file_location(name, CATALOG_API)
	mod = importlib.util.module_from_spec(spec)
	sys.modules[name] = mod
	spec.loader.exec_module(mod)
	return mod


def test_pagination_helpers():
	mod = _load_catalog_module()
	assert mod.clamp_page_length(0) == mod.DEFAULT_PAGE_LENGTH
	assert mod.clamp_page_length(999) == mod.MAX_PAGE_LENGTH
	assert mod.normalize_start(-5) == 0
	assert mod.page_has_more(2500, 2000, 100, 100) is True
	assert mod.page_has_more(2500, 2400, 100, 100) is False
	assert mod.page_has_more(2500, 2500, 100, 0) is False
	assert mod.page_has_more(0, 0, 100, 0) is False
	# Exact 2000 boundary: last page starts at 1900 with 100 items
	assert mod.page_has_more(2000, 1900, 100, 100) is False
	assert mod.is_received_count_complete(2000, 2000, False) is True
	assert mod.is_received_count_complete(1999, 2000, False) is False
	assert mod.is_received_count_complete(2000, 2000, True) is False
	assert mod.is_received_count_complete(0, 0, False) is True
	assert mod.is_received_count_complete(2500, 2500, False) is True


def test_price_selection_prefers_sales_uom():
	mod = _load_catalog_module()
	item = {"stock_uom": "Nos", "sales_uom": "Box", "conversion_factor": 12}
	prices = [
		{"uom": "Nos", "price_list_rate": 10, "currency": "AED", "batch_no": ""},
		{"uom": "Box", "price_list_rate": 100, "currency": "AED", "batch_no": "B1"},
	]
	selected = mod.select_selling_uom_and_price(item, prices)
	assert selected["uom"] == "Box"
	assert selected["price_list_rate"] == 100
	assert selected["batch_no"] == "B1"


def test_price_selection_converts_stock_rate_for_sales_uom():
	mod = _load_catalog_module()
	item = {"stock_uom": "Nos", "sales_uom": "Box", "conversion_factor": 12}
	prices = [{"uom": "Nos", "price_list_rate": 10, "currency": "AED", "batch_no": ""}]
	selected = mod.select_selling_uom_and_price(item, prices)
	assert selected["uom"] == "Box"
	assert selected["price_list_rate"] == 120


def test_ancestor_group_filter_keeps_nested_hierarchy():
	mod = _load_catalog_module()
	all_groups = [
		{"name": "All Item Groups", "parent_item_group": "", "is_group": 1, "lft": 1, "rgt": 10},
		{"name": "Food", "parent_item_group": "All Item Groups", "is_group": 1, "lft": 2, "rgt": 7},
		{"name": "Snacks", "parent_item_group": "Food", "is_group": 0, "lft": 3, "rgt": 4},
		{"name": "Drinks", "parent_item_group": "All Item Groups", "is_group": 0, "lft": 8, "rgt": 9},
	]
	filtered = mod.filter_ancestor_groups(all_groups, {"Snacks"})
	names = {g["name"] for g in filtered}
	assert names == {"Snacks", "Food", "All Item Groups"}
	# Restricted-empty must not expand to the full tree.
	assert mod.filter_ancestor_groups(all_groups, set()) == []


def test_scope_key_isolates_profile_and_price_list():
	mod = _load_catalog_module()
	a = mod.build_scope_key(
		site="s", user="u", company="c", pos_profile="P1", warehouse="W", price_list="PL1"
	)
	b = mod.build_scope_key(
		site="s", user="u", company="c", pos_profile="P1", warehouse="W", price_list="PL2"
	)
	c = mod.build_scope_key(
		site="s", user="u", company="c", pos_profile="P2", warehouse="W", price_list="PL1"
	)
	assert a != b and a != c and b != c
	# Collision-safe structured encoding (embedded separators must not collide).
	d = mod.build_scope_key(
		site="s", user="u", company="c::x", pos_profile="P1", warehouse="W", price_list="PL1"
	)
	e = mod.build_scope_key(
		site="s", user="u", company="c", pos_profile="x", warehouse="W", price_list="PL1"
	)
	assert d != e
	assert a.startswith("v1!")


def test_api_source_contracts():
	src = CATALOG_API.read_text(encoding="utf-8")
	assert "def get_catalog_snapshot_page" in src
	assert "def get_catalog_item_groups" in src
	assert "def get_catalog_manifest" in src
	assert "check_pos_profile_access" in src
	assert "hide_unavailable_items" in src
	assert "catalog_revision" in src
	assert "tabItem Barcode" in src
	assert "tabUOM Conversion Detail" in src
	# Master snapshot must not permanently exclude out-of-stock rows.
	assert "actual_qty > 0" not in src.split("def _fetch_item_page", 1)[1].split("def _batch_item_prices", 1)[0]


def test_unauthorized_profile_access_denied():
	mod = _load_catalog_module()
	frappe = sys.modules["frappe"]

	def _deny(*args, **kwargs):
		if kwargs.get("throw"):
			raise frappe.PermissionError("no access")
		return False

	original = frappe.has_permission
	frappe.has_permission = _deny
	try:
		raised = False
		try:
			mod.check_pos_profile_access("Restricted Profile")
		except Exception:
			raised = True
		assert raised
	finally:
		frappe.has_permission = original


def test_client_wiring_and_additive_db():
	db_src = DB_JS.read_text(encoding="utf-8")
	assert "DB_VERSION =" in db_src
	assert "master_customers" in db_src or "catalog_items" in db_src
	assert "catalog_staging_items" in db_src
	assert "catalog_items" in db_src
	assert "with_stores" in db_src

	snap = SNAPSHOT_JS.read_text(encoding="utf-8")
	assert "refresh_catalog" in snap
	assert "completion_status" in snap
	assert "previous_snapshot_id" in snap
	assert "active_snapshot_id" in snap
	assert "fencing_token" in snap
	assert "tx_queue" not in snap  # never clears pending queues

	preload = PRELOAD_JS.read_text(encoding="utf-8")
	assert "MAX_PAGES" not in preload
	assert "refresh_catalog" in preload
	assert "get_items" not in preload

	bundle = BUNDLE_JS.read_text(encoding="utf-8")
	assert "catalog_snapshot.js" in bundle


def test_version_target():
	src = INIT.read_text(encoding="utf-8")
	import re as _re; assert _re.search(r'__version__\s*=\s*"16\.10\.\d+"', src)


if __name__ == "__main__":
	tests = [n for n, v in globals().items() if n.startswith("test_") and callable(v)]
	failed = []
	for name in tests:
		try:
			globals()[name]()
			print("PASS", name)
		except Exception as exc:
			failed.append((name, exc))
			print("FAIL", name, exc)
	print(f"{len(tests) - len(failed)}/{len(tests)} passed")
	raise SystemExit(1 if failed else 0)

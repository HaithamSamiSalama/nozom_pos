"""Stage 17 source contracts — volatile stock/finance + residual safety."""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INIT = ROOT / "__init__.py"
VOLATILE = ROOT / "api/volatile.py"
CATALOG = ROOT / "api/catalog.py"
LOCAL = ROOT / "public/js/offline/local_pricing.js"
ADDRESS_UI = ROOT / "public/js/offline/address_ui.js"
DB = ROOT / "public/js/offline/db.js"
BUNDLE = ROOT / "public/js/nozom_pos.bundle.js"
STAGE17_JS = ROOT / "tests/test_stage17_volatile.js"


def test_volatile_api_contracts():
	src = VOLATILE.read_text(encoding="utf-8")
	assert "get_stock_batch" in src
	assert "get_customer_financials_batch" in src
	assert "refresh_after_invoice" in src
	assert "not_submitted" in src
	assert "get_customer_outstanding" in src
	assert "get_credit_limit" in src


def test_catalog_excludes_customer_prices():
	src = CATALOG.read_text(encoding="utf-8")
	assert "IFNULL(customer, '') = ''" in src
	assert "min_qty" in src
	assert "packing_unit" in src


def test_local_pricing_scope_and_conversion():
	src = LOCAL.read_text(encoding="utf-8")
	assert "assert_catalog_scope" in src
	assert "conversion_is_valid" in src
	assert "item_row.item_tax_template = unique_templates" not in src


def test_address_ui_preserves_links():
	src = ADDRESS_UI.read_text(encoding="utf-8")
	assert "existing_links" in src
	assert "Object.assign(doc, payload)" not in src or "field_payload" in src


def test_db_volatile_stores():
	src = DB.read_text(encoding="utf-8")
	m = re.search(r"DB_VERSION\s*=\s*(\d+)", src)
	assert m and int(m.group(1)) >= 11
	assert "volatile_stock" in src
	assert "volatile_finance" in src


def test_bundle_wires_volatile():
	src = BUNDLE.read_text(encoding="utf-8")
	assert "volatile_stock.js" in src
	assert "volatile_finance.js" in src
	assert "volatile_sync.js" in src


def test_stage17_suite_present():
	assert STAGE17_JS.exists()


def test_version_target():
	assert re.search(r'__version__\s*=\s*"16\.10\.\d+"', INIT.read_text(encoding="utf-8"))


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

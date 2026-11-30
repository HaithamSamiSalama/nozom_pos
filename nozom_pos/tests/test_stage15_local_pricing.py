"""Stage 15 source contracts — local item details & customer integrity."""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INIT = ROOT / "__init__.py"
CUSTOMERS = ROOT / "api/customers.py"
ADDRESS = ROOT / "api/address.py"
CATALOG = ROOT / "api/catalog.py"
LOCAL_PRICING = ROOT / "public/js/offline/local_pricing.js"
CONTROLLER = ROOT / "public/js/pos_controller.js"
BUNDLE = ROOT / "public/js/nozom_pos.bundle.js"
SNAPSHOT = ROOT / "public/js/offline/customer_snapshot.js"
STAGE15_JS = ROOT / "tests/test_stage15_local_pricing.js"
STAGE15_CUST_JS = ROOT / "tests/test_stage15_customers_integrity.js"


def test_permission_and_address_pair_contracts():
	api = CUSTOMERS.read_text(encoding="utf-8")
	assert "sorted(permitted)[:200]" not in api
	assert "_list_eligible_address_pairs" in api
	assert "_filter_readable" in api
	assert "_permitted_names" in api
	assert "unrestricted" in api
	assert "_assert_master_read_permissions" in api


def test_address_update_preserves_links():
	src = ADDRESS.read_text(encoding="utf-8")
	assert "existing_links" in src
	assert 'if "is_primary_address" in payload' in src


def test_catalog_static_item_details():
	src = CATALOG.read_text(encoding="utf-8")
	assert "_batch_item_taxes" in src
	assert "price_missing" in src
	assert "item_taxes" in src


def test_local_pricing_wired():
	assert LOCAL_PRICING.exists()
	assert "local_pricing.js" in BUNDLE.read_text(encoding="utf-8")
	ctrl = CONTROLLER.read_text(encoding="utf-8")
	assert "local_pricing" in ctrl
	assert "rate === undefined || rate === null" in ctrl


def test_group_sig_persistence():
	src = SNAPSHOT.read_text(encoding="utf-8")
	assert "persist_group_mapping" in src
	assert "validate_snapshot_page" in src


def test_stage15_suites_present():
	assert STAGE15_JS.exists()
	assert STAGE15_CUST_JS.exists()


def test_version_target():
	# Forward-compatible within 16.10.x; Stage 15 targets 16.10.12+.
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

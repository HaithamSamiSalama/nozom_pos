"""Stage 13 source contracts — customers & addresses local-first."""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INIT = ROOT / "__init__.py"
CUSTOMERS_API = ROOT / "api/customers.py"
ADDRESS_API = ROOT / "api/address.py"
PRELOAD = ROOT / "public/js/offline/preload.js"
SNAPSHOT = ROOT / "public/js/offline/customer_snapshot.js"
MEMORY = ROOT / "public/js/offline/memory_customers.js"
DB = ROOT / "public/js/offline/db.js"
BUNDLE = ROOT / "public/js/nozom_pos.bundle.js"
CART = ROOT / "public/js/pos_item_cart.js"
STATUS = ROOT / "public/js/offline/status_ui.js"
STAGE13_JS = ROOT / "tests/test_stage13_customers.js"


def test_customers_api_contracts():
	api = CUSTOMERS_API.read_text(encoding="utf-8")
	assert "get_customers_manifest" in api
	assert "get_customers_snapshot_page" in api
	assert "get_addresses_snapshot_page" in api
	assert "compute_customers_eligibility_revision" in api
	assert "compute_customers_content_revision" in api
	assert "outstanding_amount" not in api
	assert "credit_limit" not in api
	assert "MAX_CUSTOMERS =" not in api and "limit_page_length: MAX_CUSTOMERS" not in api


def test_address_batch_uncapped():
	src = ADDRESS_API.read_text(encoding="utf-8")
	assert "customers[:120]" not in src
	assert "get_addresses_for_customers" in src


def test_client_modules_wired():
	preload = PRELOAD.read_text(encoding="utf-8")
	assert "MAX_CUSTOMERS =" not in preload
	assert "ensure_memory_customers" in preload
	assert "refresh_customers_master" in preload
	assert ".slice(0, 80)" not in preload

	assert "master_customers" in DB.read_text(encoding="utf-8")
	assert "master_addresses" in DB.read_text(encoding="utf-8")
	assert re.search(r"DB_VERSION\s*=\s*1[0-9]", DB.read_text(encoding="utf-8"))

	assert "scope_key" in SNAPSHOT.read_text(encoding="utf-8")
	assert "activate_snapshot" in SNAPSHOT.read_text(encoding="utf-8")
	assert "normalize_phone" in MEMORY.read_text(encoding="utf-8")
	assert "customer_snapshot.js" in BUNDLE.read_text(encoding="utf-8")
	assert "memory_customers.js" in BUNDLE.read_text(encoding="utf-8")

	cart = CART.read_text(encoding="utf-8")
	assert "memory_customers" in cart
	assert "memory_ready" in cart

	# Refresh Items must remain intact
	assert "refresh_items_catalog" in STATUS.read_text(encoding="utf-8")


def test_stage13_suite_present():
	assert STAGE13_JS.exists()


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

"""Stage 35 / 16.10.35 source contracts — stock available, phone permanent, version."""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INIT = ROOT / "__init__.py"
VOLATILE = ROOT / "api/volatile.py"
CATALOG = ROOT / "api/catalog.py"
OFFLINE = ROOT / "api/offline.py"
STOCK_JS = ROOT / "public/js/offline/volatile_stock.js"
BOOT_JS = ROOT / "public/js/offline/offline_boot.js"
CUST_JS = ROOT / "public/js/offline/customer_store.js"
STATUS_JS = ROOT / "public/js/offline/status_ui.js"
SYNC_JS = ROOT / "public/js/offline/sync_worker.js"
STAGE35_JS = ROOT / "tests/test_stage35_offline_stock_sync.js"


def test_version_161035():
	assert '__version__ = "16.10.35"' in INIT.read_text(encoding="utf-8")


def test_volatile_available_incl_reservations():
	src = VOLATILE.read_text(encoding="utf-8")
	assert "reserved_stock" in src
	assert "get_pos_reserved_qty_map" in src
	assert "available_qty" in src
	assert "_pos_reserved_map" in src


def test_catalog_available_stock():
	src = CATALOG.read_text(encoding="utf-8")
	assert "reserved_stock" in src
	assert "get_pos_reserved_qty_map" in src


def test_phone_permanent_tokens():
	src = OFFLINE.read_text(encoding="utf-8")
	assert "not a valid phone" in src or "invalid phone" in src
	assert "VALIDATION_FAILED" in src


def test_client_stock_and_boot_gate():
	stock = STOCK_JS.read_text(encoding="utf-8")
	boot = BOOT_JS.read_text(encoding="utf-8")
	assert "check_local_availability" in stock
	assert "has_observations" in stock
	assert "missing_stock" in boot
	assert "pricing_policy_expired" in boot  # Stage 74 preserved


def test_phone_and_sync_surfaces():
	cust = CUST_JS.read_text(encoding="utf-8")
	sync = SYNC_JS.read_text(encoding="utf-8")
	assert "assert_valid_optional_phone" in cust
	assert "scrub_phone_and_requeue" in cust
	assert "is_permanent_failure" in cust
	assert "Invalid phone removed" in sync
	assert "flush_customers" in sync
	assert "flush_addresses" in sync


def test_status_compact_icons():
	src = STATUS_JS.read_text(encoding="utf-8")
	assert "es-solid-success" in src
	assert "es-solid-alert-circle" in src
	assert "es-solid-close-circle" in src
	assert "is-compact" in src


def test_suite_present():
	assert STAGE35_JS.exists()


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

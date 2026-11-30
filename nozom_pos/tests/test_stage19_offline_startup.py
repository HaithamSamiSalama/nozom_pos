# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Stage 19 source contracts — offline startup + Stage 18 residual fixes."""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _read(rel: str) -> str:
	return (ROOT / rel).read_text(encoding="utf-8")


def test_version_target():
	assert re.search(r'__version__\s*=\s*"16\.10\.\d+"', _read("__init__.py"))


def test_volatile_auth_and_batching():
	src = _read("api/volatile.py")
	assert "SUPPORTED_INVOICE_DOCTYPES" in src
	assert "_load_profile" in src
	assert "truncated\": False" in src or "truncated\": false" in src
	assert "observation_ok" in src
	assert "accounting_posting_deferred" in src
	assert "STOCK_BATCH_SIZE" in src
	assert "resolve_item_group_filter" in src


def test_eligibility_no_broad_item_modified():
	src = _read("api/catalog.py")
	# eligibility token must not include broad Item max(modified)
	fn = src.split("def compute_eligibility_revision", 1)[1].split("def compute_catalog_revision", 1)[0]
	assert "_max_modified(\"Item\")" not in fn
	assert "disabled_sig" in fn


def test_customers_eligibility_identity_signals():
	src = _read("api/customers.py")
	assert "_disabled_customer_identity_sig" in src
	assert "_customer_link_identity_sig" in src
	fn = src.split("def compute_customers_eligibility_revision", 1)[1].split(
		"def compute_customers_content_revision", 1
	)[0]
	assert '_max_modified("Customer")' not in fn
	assert "_disabled_customer_identity_sig" in fn


def test_client_modules_wired():
	bundle = _read("public/js/nozom_pos.bundle.js")
	assert "offline_boot.js" in bundle
	assert "volatile_sync.js" in bundle
	sw = _read("www/sw-nozom-pos.js")
	assert "nozom-pos-sw-v2" in sw
	assert "is_api_request" in sw
	boot = _read("public/js/offline/offline_boot.js")
	assert "persist_boot_context" in boot
	assert "evaluate_cold_startup" in boot
	sync = _read("public/js/offline/volatile_sync.js")
	assert "retryable" in sync
	assert "aggregates" in sync
	assert "slice(0, 400)" not in sync


def test_sync_lease_and_status():
	worker = _read("public/js/offline/sync_worker.js")
	assert "acquire_lease" in worker
	assert "sync_worker_lease" in worker
	status = _read("public/js/offline/status_ui.js")
	assert "Offline Ready" in status or "Ready for offline use" in status
	assert "Preparing Offline" in status or "Preparing offline data" in status
	assert "Offline Not Ready" in status


def test_cold_startup_controller_hooks():
	ctrl = _read("public/js/pos_controller.js")
	assert "load_cached_opening_entry" in ctrl
	assert "prepare_app_defaults_offline" in ctrl
	assert "Online preparation OR cold offline restore" in ctrl
	preload = _read("public/js/offline/preload.js")
	assert "evaluate_cold_startup" in preload


def test_stage19_suite_present():
	assert (ROOT / "tests/test_stage19_offline_startup.js").exists()
	assert (ROOT / "tests/test_stage19_offline_startup.py").exists()

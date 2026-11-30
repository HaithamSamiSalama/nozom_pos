"""Stage 03 — source contracts for POS group filtering (no DB writes)."""

from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
POS_OVERRIDE = ROOT / "overrides" / "point_of_sale.py"
SELECTOR = ROOT / "public" / "js" / "pos_item_selector.js"
CATALOG = ROOT / "public" / "js" / "offline" / "catalog_cache.js"
INIT = ROOT / "__init__.py"


def test_get_items_selects_item_group():
	src = POS_OVERRIDE.read_text(encoding="utf-8")
	assert "item.item_group" in src
	# Ensure the catalog SELECT list includes the column, not only search_by_term.
	select_block = src.split("items_data = frappe.db.sql(", 1)[1].split("as_dict=1", 1)[0]
	assert "item.item_group" in select_block


def test_empty_catalog_response_normalized():
	src = POS_OVERRIDE.read_text(encoding="utf-8")
	assert 'return {"items": []}' in src


def test_catalog_fail_closed_helpers_present():
	src = CATALOG.read_text(encoding="utf-8")
	assert "filter_rows_by_item_group" in src
	assert "is_unrestricted_item_group" in src
	assert "expand_group_names" in src
	assert "has_groups" not in src or "rows.some((row) => row.item_group)" not in src


def test_selector_stale_request_and_memo_scope():
	src = SELECTOR.read_text(encoding="utf-8")
	assert "_items_request_token" in src
	assert "search_memo_key" in src
	assert "allow_auto_add: false" in src
	assert "item.price_list_rate" in src or "price_list_rate ?? \"\"" in src
	assert "search_index[selling_price_list][search_term]" not in src


def test_version_is_at_least_stage_03():
    import re
    from pathlib import Path

    src = (Path(__file__).resolve().parents[1] / "__init__.py").read_text()
    match = re.search(r'__version__\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"', src)
    assert match, "Application version not found"

    version = tuple(map(int, match.group(1).split(".")))
    assert version >= (16, 10, 6), version

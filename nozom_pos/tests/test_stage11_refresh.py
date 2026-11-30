"""Stage 11 source contracts — Refresh Items + manual update policy."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INIT = ROOT / "__init__.py"
STATUS_UI = ROOT / "public/js/offline/status_ui.js"
PRELOAD = ROOT / "public/js/offline/preload.js"
MEMORY = ROOT / "public/js/offline/memory_catalog.js"
SNAPSHOT = ROOT / "public/js/offline/catalog_snapshot.js"
CACHE = ROOT / "public/js/offline/catalog_cache.js"
SELECTOR = ROOT / "public/js/pos_item_selector.js"
CATALOG_PY = ROOT / "api/catalog.py"
AR = ROOT / "translations/ar.csv"
SCSS = ROOT / "public/scss/nozom_pos.bundle.scss"
HARNESS = ROOT / "tests/test_catalog_idb_harness.html"
STAGE11_JS = ROOT / "tests/test_stage11_refresh.js"


def test_refresh_button_and_i18n():
	status = STATUS_UI.read_text(encoding="utf-8")
	assert "Refresh Items" in status
	assert "Items updated successfully" in status
	assert "refresh_items_catalog" in status
	assert "refresh_in_flight" in status
	assert "Updating items…" in status

	ar = AR.read_text(encoding="utf-8")
	assert "تحديث الأصناف" in ar
	assert "تم تحديث الأصناف بنجاح" in ar

	scss = SCSS.read_text(encoding="utf-8")
	assert ".nozom-refresh-items-btn" in scss
	assert '[dir="rtl"] .nozom-refresh-items-btn' in scss


def test_manual_update_policy_and_auth():
	preload = PRELOAD.read_text(encoding="utf-8")
	assert "CatalogAuthorizationError" in preload
	assert "eligibility_changed" in preload
	assert "pending_manual_refresh" in preload
	assert "refresh_items_catalog" in preload

	api = CATALOG_PY.read_text(encoding="utf-8")
	assert "compute_eligibility_revision" in api
	assert "_item_content_sig" in api
	assert "NOT cross-request caching" in api
	# today used for validity window filter only — not returned as a standalone token
	fn = api.split("def _price_effective_sig", 1)[1].split("\ndef ", 1)[0]
	assert "return" in fn
	assert "today" not in fn.split("return", 1)[1]


def test_source_audit_corrections():
	memory = MEMORY.read_text(encoding="utf-8")
	assert "resolve_row_for_uom" in memory
	assert "Do not inject primary barcode" in memory or "authoritative" in memory.lower()
	assert "hide_unavailable_items" in memory

	selector = SELECTOR.read_text(encoding="utf-8")
	assert "memory_catalog_ready" in selector
	assert "is_ready_for_scope" in selector
	assert "apply_catalog_refresh_success" in selector

	snap = SNAPSHOT.read_text(encoding="utf-8")
	assert "assert_lease_still_held" in snap
	assert "release_lease" in snap
	assert "Protect newer in-progress" in snap
	assert "queueMicrotask(() => { tx.oncomplete" not in snap

	cache = CACHE.read_text(encoding="utf-8")
	assert "legacy_group" in cache
	assert "legacy_row_matches_scope" in cache


def test_harness_and_tests_present():
	assert STAGE11_JS.exists()
	assert HARNESS.exists()
	harness = HARNESS.read_text(encoding="utf-8")
	assert "nozom_pos_stage11_harness" in harness
	assert "catalog_snapshot.js" in harness
	assert "activate_snapshot" in harness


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
	total = len([n for n in globals() if n.startswith("test_")])
	print(f"{total - len(failed)}/{total} passed")
	raise SystemExit(1 if failed else 0)

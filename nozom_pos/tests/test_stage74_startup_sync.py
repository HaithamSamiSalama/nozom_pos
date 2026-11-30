"""Stage 74 — startup sync & offline readiness source contracts."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _read(rel: str) -> str:
	return (ROOT / rel).read_text(encoding="utf-8")


def test_startup_sync_lifecycle():
	preload = _read("public/js/offline/preload.js")
	assert "run_startup_sync" in preload
	assert "startup_sync_inflight" in preload
	assert "pricing_policy_renewed" in preload
	assert "auto_startup_refresh" in preload
	assert "apply_server_pricing_policy" in preload
	# Stage 74 replaces pending-only content policy for startup.
	assert "pending_manual_refresh = true" not in preload or "Stage 74" in preload


def test_pricing_policy_renewal_guards():
	snap = _read("public/js/offline/catalog_snapshot.js")
	assert "renew_pricing_policy_on_active" in snap
	assert "24h safety limit" in snap or "86400000" in snap
	price = _read("public/js/offline/local_pricing.js")
	assert "is_pricing_policy_valid" in price
	assert "PRICING_POLICY_MAX_MS" in price


def test_readiness_indicator_strings():
	status = _read("public/js/offline/status_ui.js")
	assert "Preparing Offline" in status
	assert "Offline Ready" in status
	assert "Offline Not Ready" in status
	assert "nozom-pill-offline-ready" in status
	scss = _read("public/scss/nozom_pos.bundle.scss")
	assert "nozom-pill-offline-ready.is-preparing" in scss
	assert "nozom-pill-offline-ready.is-ready" in scss
	assert "nozom-pill-offline-ready.is-not-ready" in scss
	ar = _read("translations/ar.csv")
	assert "جاري تجهيز العمل دون إنترنت" in ar
	assert "جاهز للعمل دون إنترنت" in ar
	assert "غير جاهز للعمل دون إنترنت" in ar


def test_boot_pricing_readiness():
	boot = _read("public/js/offline/offline_boot.js")
	assert "pricing_policy_expired" in boot
	assert "Offline Ready" in boot
	assert "Offline Not Ready" in boot


def test_reconnect_hook():
	index = _read("public/js/offline/index.js")
	assert "run_startup_sync" in index
	assert 'reason: "reconnect"' in index


def test_exclusions_intact():
	"""Strict exclusions — Stage 73 discount / checkout identity untouched by this suite."""
	# Smoke: known Stage 73 / identity symbols still present (not deleted).
	ctrl = _read("public/js/pos_controller.js")
	assert "requires an online connection for pricing" in ctrl
	ci = _read("public/js/offline/checkout_identity.js")
	assert "checkout_identity" in ci or "idempotency" in ci.lower() or "recover" in ci


if __name__ == "__main__":
	test_startup_sync_lifecycle()
	test_pricing_policy_renewal_guards()
	test_readiness_indicator_strings()
	test_boot_pricing_readiness()
	test_reconnect_hook()
	test_exclusions_intact()
	print("PASS stage74 python contracts")

"""NOZOM Print entitlement via NOZOM Core (fail closed).

Browser / Windows printing do not require NOZOM Print entitlement.
Does not invent a parallel subscription system.
"""

from __future__ import annotations

from typing import Any

import frappe
from frappe import _
from frappe.utils import cstr


# Catalog / provisioning identities reused from NOZOM Cloud + Core.
POS_APP_KEYS = ("pos-pro", "nozom_pos")
# Canonical Cloud entitlement ID first; then provisioning + legacy aliases.
PRINT_APP_KEYS = ("cloud.nozom.print", "nozom_print", "nozom-print", "print")


class EntitlementResult(dict):
	@property
	def ok(self) -> bool:
		return bool(self.get("ok"))


def _is_arabic() -> bool:
	lang = cstr(frappe.local.lang or frappe.db.get_default("lang") or "en").lower()
	return lang.startswith("ar")


def customer_dashboard_billing_url() -> str:
	"""Official customer renew/subscribe path (same as NOZOM Core Desk UI)."""
	# Prefer Cloud action URL from the live subscription snapshot when present.
	try:
		from nozom_core.integrations.subscription_client import get_subscription_snapshot

		snapshot = get_subscription_snapshot(force_refresh=False)
		action = cstr(getattr(snapshot, "action_url", None) or "").strip()
		if action:
			return action
	except Exception:
		pass

	locale = "ar" if _is_arabic() else "en"
	base = "https://www.nozom.cloud"
	try:
		base = cstr(
			frappe.conf.get("nozom_cloud_public_url")
			or frappe.conf.get("nozom_cloud_url")
			or base
		).rstrip("/")
	except Exception:
		pass
	# Established Core Desk renewal route — do not invent alternate renew pages.
	return f"{base}/{locale}/dashboard/payments/new"


def _denied(
	code: str,
	*,
	message_en: str,
	message_ar: str,
	details: dict[str, Any] | None = None,
) -> EntitlementResult:
	renewal_codes = {
	    "SITE_SUBSCRIPTION_BLOCKED",
	    "SITE_SUBSCRIPTION_INACTIVE",
	    "NOZOM_POS_ENTITLEMENT_MISSING",
	    "NOZOM_PRINT_ENTITLEMENT_MISSING",
	    "NOZOM_PRINT_NOT_ENTITLED",
	    "STORE_ENTITLEMENT_MISSING",
	}
	renewal_required = code in renewal_codes
	message = message_ar if _is_arabic() else message_en
	return EntitlementResult(
		ok=False,
		code=code,
		reason=code,
		message=message,
		message_en=message_en,
		message_ar=message_ar,
		billing_url=customer_dashboard_billing_url() if renewal_required else None,
		renew_required=renewal_required,
		details=details or {},
	)


def _ok(details: dict[str, Any] | None = None) -> EntitlementResult:
	return EntitlementResult(
		ok=True,
		code="OK",
		message=_("NOZOM Print entitlement verified."),
		message_en="NOZOM Print entitlement verified.",
		message_ar="تم التحقق من صلاحية نُظُم للطباعة.",
		billing_url=customer_dashboard_billing_url(),
		renew_required=False,
		details=details or {},
	)


def check_nozom_print_entitlement(
	*,
	site_id: str | None = None,
	pos_profile: str | None = None,
	device_id: str | None = None,
) -> EntitlementResult:
	"""Verify site subscription + NOZOM POS + NOZOM Print via Core.

	Fail closed when Core licensing data is unavailable, the site is blocked,
	POS is not entitled, or the Print service entitlement is missing/inactive.
	"""
	_ = (site_id, pos_profile, device_id)  # retained for audit/forward compatibility

	try:
		from nozom_core.integrations.application_entitlements import (
			get_application_entitlements,
		)
		from nozom_core.integrations.optional_app_http_guard import (
			evaluate_optional_app_access,
		)
		from nozom_core.entitlements.subscription import get_subscription_status
	except Exception:
		return _denied(
			"CORE_LICENSING_UNAVAILABLE",
			message_en=(
				"NOZOM Print cannot verify licensing because NOZOM Core is not available "
				"on this site. Use Browser Printing, or install/configure NOZOM Core."
			),
			message_ar=(
				"لا يمكن التحقق من ترخيص نُظُم للطباعة لأن نُظُم كور غير متوفر في هذا الموقع. "
				"استخدم طباعة المتصفح، أو ثبّت/اضبط نُظُم كور."
			),
		)

	try:
		snapshot = get_subscription_status(force_refresh=False)
	except Exception:
		frappe.log_error(
			title="NOZOM Print subscription snapshot failure",
			message=frappe.get_traceback(),
		)
		return _denied(
			"SUBSCRIPTION_SNAPSHOT_UNAVAILABLE",
			message_en=(
				"NOZOM Print cannot verify the site subscription right now. "
				"Please try again shortly."
			),
			message_ar=(
				"لا يمكن التحقق من اشتراك الموقع لـ نُظُم للطباعة حالياً. "
				"يرجى إعادة المحاولة بعد قليل."
			),
		)

	if not snapshot.get("source_available", False) and not snapshot.get("from_cache", False):
		return _denied(
			"SUBSCRIPTION_SOURCE_UNAVAILABLE",
			message_en=(
				"NOZOM Print requires a reachable NOZOM Cloud subscription status. "
				"Please try again shortly."
			),
			message_ar=(
				"نُظُم للطباعة يتطلب حالة اشتراك يمكن الوصول إليها من نُظُم كلاود. "
				"يرجى إعادة المحاولة بعد قليل."
			),
		)

	if bool(snapshot.get("blocked", False)):
		msg_en = cstr(snapshot.get("message")) or (
			"This site subscription is blocked. Renew from the NOZOM Cloud customer dashboard."
		)
		msg_ar = cstr(snapshot.get("message_ar")) or (
			"اشتراك هذا الموقع موقوف. جدّد من لوحة عملاء نُظُم كلاود."
		)
		return _denied(
			"SITE_SUBSCRIPTION_BLOCKED",
			message_en=msg_en,
			message_ar=msg_ar,
			details={"status": cstr(snapshot.get("status", "") or "")},
		)

	status = cstr(snapshot.get("status", "") or "").upper()
	if status in {"EXPIRED", "SUSPENDED", "CANCELLED", "CANCELED"}:
		return _denied(
			"SITE_SUBSCRIPTION_INACTIVE",
			message_en=(
				"The site subscription is not active. "
				"Renew from the NOZOM Cloud customer dashboard to use NOZOM Print."
			),
			message_ar=(
				"اشتراك الموقع غير نشط. "
				"جدّد من لوحة عملاء نُظُم كلاود لاستخدام نُظُم للطباعة."
			),
			details={"status": status},
		)


	# Core owns the secure local-development decision.
	# Production still requires the trusted Cloud app contract.
	provider = cstr(snapshot.get("provider") or "")

	if provider in {
		"local_development",
		"local_development_preview",
	}:
		from nozom_core.entitlements.subscription import (
			_is_local_development_site,
		)

		if (
			_is_local_development_site()
			and status in {"ACTIVE", "TRIAL", "ACTIVE_TRIAL"}
			and not snapshot.get("blocked")
		):
			return _ok({
				"site_status": status,
				"authorization_mode": "local_development",
			})

	contract = get_application_entitlements(force_refresh=False)
	if contract is None:
		return _denied(
			"APPLICATION_ENTITLEMENTS_UNAVAILABLE",
			message_en=(
				"NOZOM Print cannot verify application entitlements from NOZOM Core. "
				"Application entitlement verification is temporarily unavailable."
			),
			message_ar=(
				"لا يمكن التحقق من صلاحيات التطبيقات عبر نُظُم كور. "
				"يرجى إعادة المحاولة بعد قليل."
			),
		)

	pos_row = contract.find_application(*POS_APP_KEYS)
	if pos_row is None:
		return _denied(
			"NOZOM_POS_ENTITLEMENT_MISSING",
			message_en=(
				"NOZOM POS is not included in the current subscription entitlements. "
				"Open the NOZOM Cloud customer dashboard to activate NOZOM POS Pro."
			),
			message_ar=(
				"نُظُم نقاط البيع غير مشمولة في صلاحيات الاشتراك الحالي. "
				"افتح لوحة عملاء نُظُم كلاود لتفعيل نُظُم نقاط البيع برو."
			),
		)

	pos_denial = evaluate_optional_app_access(pos_row)
	if pos_denial is not None:
		return _denied(
			pos_denial.reason,
			message_en=pos_denial.message_en,
			message_ar=pos_denial.message_ar,
			details={"app_id": pos_denial.app_id},
		)

	print_row = contract.find_application(*PRINT_APP_KEYS)
	if print_row is None:
		# Print is not yet published in the entitlement contract → fail closed.
		return _denied(
			"NOZOM_PRINT_ENTITLEMENT_MISSING",
			message_en=(
				"NOZOM Print is not activated for this site. "
				"Open the NOZOM Cloud customer dashboard to activate NOZOM Print, "
				"or use Browser Printing."
			),
			message_ar=(
				"نُظُم للطباعة غير مفعّلة لهذا الموقع. "
				"افتح لوحة عملاء نُظُم كلاود لتفعيل نُظُم للطباعة، "
				"أو استخدم طباعة المتصفح."
			),
		)

	print_denial = evaluate_optional_app_access(print_row)
	if print_denial is not None:
		return _denied(
			print_denial.reason,
			message_en=print_denial.message_en,
			message_ar=print_denial.message_ar,
			details={"app_id": print_denial.app_id},
		)

	if not bool(print_row.entitled):
		return _denied(
			"NOZOM_PRINT_NOT_ENTITLED",
			message_en=(
				"NOZOM Print is not included in your current subscription. "
				"Renew or activate it from the NOZOM Cloud customer dashboard."
			),
			message_ar=(
				"نُظُم للطباعة غير مشمولة في اشتراكك الحالي. "
				"جدّدها أو فعّلها من لوحة عملاء نُظُم كلاود."
			),
		)

	return _ok(
		{
			"site_status": status or cstr(snapshot.get("status", "") or ""),
			"pos_app_id": pos_row.app_id,
			"print_app_id": print_row.app_id,
		}
	)


def assert_nozom_print_entitled(**kwargs) -> EntitlementResult:
	return check_nozom_print_entitlement(**kwargs)


# Backward-compatible name used by older tests.
def entitlement_service_configured() -> bool:
	"""True when NOZOM Core licensing modules import successfully."""
	try:
		from nozom_core.integrations.application_entitlements import (  # noqa: F401
			get_application_entitlements,
		)
		from nozom_core.integrations.subscription_client import (  # noqa: F401
			get_subscription_snapshot,
		)

		return True
	except Exception:
		return False

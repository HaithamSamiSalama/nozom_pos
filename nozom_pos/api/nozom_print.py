"""Whitelisted API for NOZOM Print jobs, tickets, and pairing helpers."""

from __future__ import annotations

import frappe
from frappe import _
from frappe.utils import cint, cstr

from nozom_pos.printing.contract import (
	JOB_TYPE_KITCHEN,
	assert_document_printable,
	build_print_job,
	job_for_agent,
	load_job,
	resolve_job_type,
	store_job,
	update_job_status,
)
from nozom_pos.printing.entitlement import (
	check_nozom_print_entitlement,
	customer_dashboard_billing_url,
)
from nozom_pos.printing.methods import (
	METHOD_BROWSER,
	METHOD_NOZOM_PRINT,
	resolve_printing_method,
)
from nozom_pos.printing.ticket import (
	ensure_signing_keypair,
	ensure_signing_keypair_configured,
	get_ticket_public_key_hex,
	issue_print_ticket,
)


def _pos_profile_method(pos_profile: str) -> str:
	if not pos_profile:
		return METHOD_BROWSER
	if not frappe.db.exists("POS Profile", pos_profile):
		return METHOD_BROWSER
	raw = frappe.db.get_value("POS Profile", pos_profile, "nozom_printing_method")
	return resolve_printing_method(raw_value=raw)


@frappe.whitelist()
def get_printing_method(pos_profile: str | None = None):
	"""Return the effective Printing Method for a POS Profile (Browser default)."""
	method = _pos_profile_method(cstr(pos_profile or ""))
	return {
		"printing_method": method,
		"billing_url": customer_dashboard_billing_url(),
	}


@frappe.whitelist()
def get_print_connection_bootstrap(pos_profile: str | None = None):
	"""Data needed for the customer-facing Connect Device flow (no secrets).

	Lazy-provisions the site Ed25519 signing key only for authenticated,
	entitled callers. Unauthorized requests never trigger generation.
	"""
	method = _pos_profile_method(cstr(pos_profile or ""))
	entitlement = check_nozom_print_entitlement(
		site_id=frappe.local.site,
		pos_profile=cstr(pos_profile or ""),
	)
	public_key = None
	signing_ready = False
	signing_error = None

	if entitlement.ok:
		# Entitled path may auto-provision a missing key (never rotate invalid).
		try:
			public_key = ensure_signing_keypair(allow_generate=True)["public_key_hex"]
			signing_ready = True
		except Exception as exc:
			signing_error = cstr(exc)
	else:
		# Unauthorized: report existing key only — do not provision.
		try:
			public_key = get_ticket_public_key_hex()
			signing_ready = True
		except Exception:
			signing_ready = False

	return {
		"ok": True,
		"printing_method": method,
		"site_id": cstr(frappe.local.site),
		"origin": cstr(frappe.utils.get_url()).rstrip("/"),
		"agent_base": cstr(
			frappe.conf.get("nozom_print_agent_base") or "http://127.0.0.1:17355"
		),
		"ticket_public_key_hex": public_key,
		"signing_ready": signing_ready,
		"signing_error": signing_error,
		"entitlement": entitlement,
		"billing_url": entitlement.get("billing_url") or customer_dashboard_billing_url(),
		# Pairing remains unavailable when signing keys or entitlements fail closed.
		"pairing_available": bool(
			method == METHOD_NOZOM_PRINT and entitlement.ok and signing_ready
		),
	}


@frappe.whitelist()
def request_print_job(
	doctype: str,
	name: str,
	job_type: str | None = None,
	device_id: str | None = None,
	pos_profile: str | None = None,
	station: str | None = None,
	printer: str | None = None,
	print_format: str | None = None,
	letter_head: str | None = None,
	language: str | None = None,
	kitchen: int | None = None,
):
	"""Create a NOZOM Print job with a short-lived Ed25519 ticket.

	Fails closed when Core entitlements or signing keys are missing.
	Does not submit or alter the invoice.
	"""
	doctype = cstr(doctype)
	name = cstr(name)
	pos_profile = cstr(pos_profile or "")
	device_id = cstr(device_id or "") or "web-client"

	method = _pos_profile_method(pos_profile)
	if method != METHOD_NOZOM_PRINT:
		frappe.throw(
			_(
				"This POS Profile is not set to NOZOM Print. "
				"Current method: {0}."
			).format(method),
			frappe.ValidationError,
		)

	doc = assert_document_printable(doctype, name)

	resolved_type = cstr(job_type or "").upper()
	if not resolved_type:
		resolved_type = resolve_job_type(
			is_return=bool(cint(doc.get("is_return"))),
			kitchen=bool(cint(kitchen)),
		)

	entitlement = check_nozom_print_entitlement(
		site_id=frappe.local.site,
		pos_profile=pos_profile or cstr(doc.get("pos_profile") or ""),
		device_id=device_id,
	)
	if not entitlement.ok:
		return {
			"ok": False,
			"code": entitlement.get("code"),
			"message": entitlement.get("message"),
			"message_en": entitlement.get("message_en"),
			"message_ar": entitlement.get("message_ar"),
			"billing_url": entitlement.get("billing_url"),
			"renew_required": entitlement.get("renew_required") is True,
			"job": None,
		}

	try:
		ensure_signing_keypair(allow_generate=True)
	except Exception as exc:
		return {
			"ok": False,
			"code": "SIGNING_KEY_MISSING",
			"message": cstr(exc),
			"billing_url": customer_dashboard_billing_url(),
			"renew_required": False,
			"job": None,
		}

	# Optional PDF mode for normal document printers.
	# Kitchen jobs and sites without this setting retain ESC/POS.
	payload = None
	payload_mode = cstr(
		frappe.conf.get("nozom_print_receipt_payload_format") or "ESC_POS"
	).strip().upper()

	if payload_mode not in ("ESC_POS", "PDF"):
		frappe.throw(
			_("Invalid NOZOM Print receipt payload format: {0}").format(payload_mode),
			frappe.ValidationError,
		)

	if payload_mode == "PDF" and resolved_type != JOB_TYPE_KITCHEN:
		import base64
		import hashlib

		try:
			pdf_bytes = frappe.get_print(
				doctype,
				name,
				print_format=print_format or None,
				as_pdf=True,
				pdf_generator="chrome",
				letterhead=letter_head or None,
			)
		except Exception:
			frappe.log_error(
				title="NOZOM Print PDF generation failed",
				message=frappe.get_traceback(),
			)
			raise

		if not isinstance(pdf_bytes, bytes) or not pdf_bytes.startswith(b"%PDF-"):
			frappe.throw(_("NOZOM Print did not generate a valid PDF."))

		payload = {
			"format": "PDF",
			"content_b64": base64.b64encode(pdf_bytes).decode("ascii"),
			"sha256": hashlib.sha256(pdf_bytes).hexdigest(),
		}

	job = build_print_job(
		doctype=doctype,
		docname=name,
		job_type=resolved_type,
		device_id=device_id,
		pos_profile=pos_profile or cstr(doc.get("pos_profile") or ""),
		station=station,
		printer=printer,
		payload=payload,
		print_format=print_format or None,
		letter_head=letter_head or None,
		language=language or None,
		doc=doc,
	)
	ticket = issue_print_ticket(
		site_id=job["site_id"],
		device_id=job["device_id"],
		job_id=job["job_id"],
		job_type=job["job_type"],
		document_type=job["document_type"],
		document_name=job["document_name"],
		station_id=job["station_id"],
		printer_id=job["printer_id"],
		payload_sha256=job["payload"]["sha256"],
	)
	job["print_ticket"] = ticket
	store_job(job)

	return {
		"ok": True,
		"code": "OK",
		"message": _("Print job ready."),
		"billing_url": customer_dashboard_billing_url(),
		"renew_required": False,
		"job": job,
		"agent_job": job_for_agent(job),
		"ticket_public_key_hex": get_ticket_public_key_hex(),
		"agent_endpoint": cstr(
			frappe.conf.get("nozom_print_agent_endpoint") or "http://127.0.0.1:17355/print"
		),
		"agent_base": cstr(
			frappe.conf.get("nozom_print_agent_base") or "http://127.0.0.1:17355"
		),
	}


@frappe.whitelist()
def mark_print_job_status(job_id: str, status: str, error: str | None = None):
	"""Update QUEUED → SENT / FAILED. SENT is not paper confirmation."""
	job = update_job_status(cstr(job_id), cstr(status), error=error)
	return {"ok": True, "job": job}


@frappe.whitelist()
def get_print_job(job_id: str):
	job = load_job(cstr(job_id))
	if not job:
		frappe.throw(_("Print job {0} was not found.").format(job_id))
	return {"ok": True, "job": job}

"""Unified NOZOM POS ↔ NOZOM Print job contract (job-v1)."""

from __future__ import annotations

import base64
import hashlib
import uuid
from typing import Any

import frappe
from frappe import _
from frappe.utils import cint, cstr, now_datetime

from nozom_pos.printing.methods import METHOD_NOZOM_PRINT

JOB_TYPE_RECEIPT = "RECEIPT"
JOB_TYPE_RETURN = "RETURN"
JOB_TYPE_KITCHEN = "KITCHEN"
ALLOWED_JOB_TYPES = frozenset({JOB_TYPE_RECEIPT, JOB_TYPE_RETURN, JOB_TYPE_KITCHEN})

STATUS_QUEUED = "QUEUED"
STATUS_SENT = "SENT"
STATUS_FAILED = "FAILED"
ALLOWED_STATUSES = frozenset({STATUS_QUEUED, STATUS_SENT, STATUS_FAILED})

CONTRACT_VERSION = "1"
CACHE_PREFIX = "nozom_print_job::"


def new_job_id() -> str:
	return str(uuid.uuid4())


def resolve_job_type(*, is_return: bool = False, kitchen: bool = False) -> str:
	if kitchen:
		return JOB_TYPE_KITCHEN
	if is_return:
		return JOB_TYPE_RETURN
	return JOB_TYPE_RECEIPT


def assert_document_printable(doctype: str, name: str) -> dict[str, Any]:
	"""Ensure the document exists and is submitted. Never re-submit."""
	if not doctype or not name:
		frappe.throw(_("Document is required for printing."), frappe.ValidationError)
	if not frappe.db.exists(doctype, name):
		frappe.throw(_("Document {0} {1} was not found.").format(doctype, name))

	doc = frappe.get_doc(doctype, name)
	if cint(doc.get("docstatus")) != 1:
		frappe.throw(
			_(
				"Printing with NOZOM Print is allowed only after the invoice is submitted successfully."
			),
			frappe.ValidationError,
		)
	if not frappe.has_permission(doctype, "print", doc=doc) and not frappe.has_permission(
		doctype, "read", doc=doc
	):
		frappe.throw(_("Not permitted"), frappe.PermissionError)

	return doc.as_dict()


def _sha256_hex(data: bytes) -> str:
	return hashlib.sha256(data).hexdigest()


def build_escpos_payload(doc: dict[str, Any], *, job_type: str) -> dict[str, str]:
	"""Minimal ESC/POS text payload for the local agent (not a template redesign)."""
	lines = [
		"NOZOM PRINT",
		f"Type: {job_type}",
		f"Doc: {cstr(doc.get('name') or '')}",
		f"Customer: {cstr(doc.get('customer_name') or doc.get('customer') or '')}",
		f"Total: {cstr(doc.get('rounded_total') or doc.get('grand_total') or '')} {cstr(doc.get('currency') or '')}",
		f"Return: {cint(doc.get('is_return'))}",
		f"Order: {cstr(doc.get('nozom_order_number') or '')}",
		"",
	]
	raw = "\n".join(lines).encode("utf-8")
	return {
		"format": "ESC_POS",
		"content_b64": base64.b64encode(raw).decode("ascii"),
		"sha256": _sha256_hex(raw),
	}


def build_print_job(
	*,
	doctype: str,
	docname: str,
	job_type: str,
	device_id: str,
	pos_profile: str = "",
	station_id: str | None = None,
	printer_id: str | None = None,
	# Legacy aliases
	station: str | None = None,
	printer: str | None = None,
	print_format: str | None = None,
	letter_head: str | None = None,
	language: str | None = None,
	payload: dict[str, Any] | None = None,
	print_ticket: str | None = None,
	status: str = STATUS_QUEUED,
	doc: dict[str, Any] | None = None,
) -> dict[str, Any]:
	job_type = cstr(job_type).upper()
	if job_type not in ALLOWED_JOB_TYPES:
		frappe.throw(_("Invalid print job type: {0}").format(job_type))

	status = cstr(status).upper() or STATUS_QUEUED
	if status not in ALLOWED_STATUSES:
		status = STATUS_QUEUED

	resolved_station = cstr(station_id or station or "").strip() or (
		"kitchen" if job_type == JOB_TYPE_KITCHEN else "receipt"
	)
	resolved_printer = cstr(printer_id or printer or "").strip() or "default"

	if payload is None:
		payload = build_escpos_payload(doc or {"name": docname}, job_type=job_type)
	else:
		# Ensure required payload shape.
		fmt = cstr(payload.get("format") or "ESC_POS")
		content_b64 = cstr(payload.get("content_b64") or "")
		sha = cstr(payload.get("sha256") or "").lower()
		if not content_b64 or not sha:
			payload = build_escpos_payload(doc or {"name": docname}, job_type=job_type)
		else:
			payload = {
				"format": fmt,
				"content_b64": content_b64,
				"sha256": sha,
			}

	job_id = new_job_id()
	site_id = cstr(frappe.local.site)
	job = {
		# job-v1 wire fields (camelCase aliases added for the desktop agent).
		"contract_version": CONTRACT_VERSION,
		"site_id": site_id,
		"device_id": cstr(device_id or "unknown-device"),
		"job_id": job_id,
		"job_type": job_type,
		"document_type": cstr(doctype),
		"document_name": cstr(docname),
		"station_id": resolved_station,
		"printer_id": resolved_printer,
		"payload": payload,
		"print_ticket": cstr(print_ticket) if print_ticket else None,
		"status": status,
		"paper_confirmed": False,
		"requires_manual_reconcile": False,
		"error": None,
		"spooler_ref": None,
		"attempts": 0,
		"source": "nozom_pos",
		"created_at": str(now_datetime()),
		"updated_at": str(now_datetime()),
		# POS-only metadata (stripped before agent submit if needed).
		"printing_method": METHOD_NOZOM_PRINT,
		"pos_profile": cstr(pos_profile or ""),
		"print_format": cstr(print_format or "") or None,
		"letter_head": cstr(letter_head or "") or None,
		"language": cstr(language or "") or None,
	}
	return job


def job_for_agent(job: dict[str, Any]) -> dict[str, Any]:
	"""Project a POS job into the desktop camelCase job-v1 shape."""
	payload = job.get("payload") or {}
	return {
		"contractVersion": CONTRACT_VERSION,
		"siteId": job["site_id"],
		"deviceId": job["device_id"],
		"jobId": job["job_id"],
		"jobType": job["job_type"],
		"documentType": job["document_type"],
		"documentName": job["document_name"],
		"stationId": job["station_id"],
		"printerId": job["printer_id"],
		"payload": {
			"format": payload.get("format"),
			"contentB64": payload.get("content_b64"),
			"sha256": payload.get("sha256"),
		},
		"printTicket": job.get("print_ticket"),
		"status": job.get("status") or STATUS_QUEUED,
		"paperConfirmed": False,
		"requiresManualReconcile": False,
		"error": job.get("error"),
		"spoolerRef": None,
		"attempts": int(job.get("attempts") or 0),
		"source": "nozom_pos",
		"createdAt": job.get("created_at") or "",
		"updatedAt": job.get("updated_at") or "",
	}


def store_job(job: dict[str, Any], *, ttl: int = 86400) -> None:
	frappe.cache().set_value(f"{CACHE_PREFIX}{job['job_id']}", job, expires_in_sec=ttl)


def load_job(job_id: str) -> dict[str, Any] | None:
	return frappe.cache().get_value(f"{CACHE_PREFIX}{cstr(job_id)}")


def update_job_status(job_id: str, status: str, *, error: str | None = None) -> dict[str, Any]:
	job = load_job(job_id)
	if not job:
		frappe.throw(_("Print job {0} was not found.").format(job_id))
	status = cstr(status).upper()
	if status not in ALLOWED_STATUSES:
		frappe.throw(_("Invalid print job status: {0}").format(status))
	job["status"] = status
	job["updated_at"] = str(now_datetime())
	job["error"] = cstr(error) if error else None
	if status == STATUS_SENT:
		job["paper_confirmed"] = False
	store_job(job)
	return job

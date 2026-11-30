"""Ed25519 print tickets matching NOZOM Print desktop verification.

Wire format: ``base64url(claims_json).base64url(signature)`` (URL-safe, no pad).
Claims JSON field order MUST match ``TicketClaims`` in nozom_print ticket.rs.
Private signing keys never leave the Frappe server.
"""

from __future__ import annotations

import base64
import json
import secrets
import time
from typing import Any

import frappe
from frappe import _
from frappe.utils import cstr

from cryptography.hazmat.primitives.asymmetric.ed25519 import (
	Ed25519PrivateKey,
	Ed25519PublicKey,
)
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.serialization import (
	Encoding,
	NoEncryption,
	PrivateFormat,
	PublicFormat,
)

TICKET_TTL_SECONDS = 120
TICKET_VERSION = 1

# Exact field order required by NOZOM Print (serde_json struct order).
_CLAIMS_FIELD_ORDER = (
	"v",
	"site_id",
	"device_id",
	"job_id",
	"job_type",
	"document_type",
	"document_name",
	"station_id",
	"printer_id",
	"payload_sha256",
	"iat",
	"exp",
	"nonce",
)


def _b64url(data: bytes) -> str:
	return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _b64url_decode(data: str) -> bytes:
	padded = data + ("=" * (-len(data) % 4))
	return base64.urlsafe_b64decode(padded.encode("ascii"))


def _canonical_claims_bytes(claims: dict[str, Any]) -> bytes:
	ordered = {key: claims[key] for key in _CLAIMS_FIELD_ORDER}
	# Compact separators, preserve insertion order (Python 3.7+).
	return json.dumps(ordered, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _load_private_key() -> Ed25519PrivateKey:
	raw = cstr(frappe.conf.get("nozom_print_ed25519_private_key_hex") or "").strip()
	if not raw:
		frappe.throw(
			_(
				"NOZOM Print signing key is not configured on this site "
				"(nozom_print_ed25519_private_key_hex). Fail closed."
			),
			frappe.ValidationError,
		)
	try:
		key_bytes = bytes.fromhex(raw)
	except ValueError:
		frappe.throw(
			_("NOZOM Print signing key hex is invalid."),
			frappe.ValidationError,
		)
	if len(key_bytes) != 32:
		frappe.throw(
			_("NOZOM Print signing key must be 32 bytes (Ed25519)."),
			frappe.ValidationError,
		)
	return Ed25519PrivateKey.from_private_bytes(key_bytes)


def get_ticket_public_key_hex() -> str:
	"""Return the site verification public key (safe to share with NOZOM Print)."""
	private = _load_private_key()
	public = private.public_key()
	return public.public_bytes(Encoding.Raw, PublicFormat.Raw).hex()


def ensure_signing_keypair_configured() -> dict[str, str]:
	"""Return public key hex; fail closed when private key is missing/invalid."""
	return {"public_key_hex": get_ticket_public_key_hex()}


def issue_print_ticket(
	*,
	site_id: str,
	device_id: str,
	job_id: str,
	job_type: str,
	document_type: str,
	document_name: str,
	station_id: str,
	printer_id: str,
	payload_sha256: str,
	ttl_seconds: int = TICKET_TTL_SECONDS,
) -> str:
	"""Create a short-lived Ed25519 print ticket bound to the job claims."""
	now = int(time.time())
	claims = {
		"v": TICKET_VERSION,
		"site_id": cstr(site_id),
		"device_id": cstr(device_id),
		"job_id": cstr(job_id),
		"job_type": cstr(job_type),
		"document_type": cstr(document_type),
		"document_name": cstr(document_name),
		"station_id": cstr(station_id),
		"printer_id": cstr(printer_id),
		"payload_sha256": cstr(payload_sha256).lower(),
		"iat": now,
		"exp": now + max(30, int(ttl_seconds or TICKET_TTL_SECONDS)),
		"nonce": secrets.token_hex(8),
	}
	body = _canonical_claims_bytes(claims)
	signature = _load_private_key().sign(body)
	return f"{_b64url(body)}.{_b64url(signature)}"


def verify_print_ticket_local(
	ticket: str,
	*,
	job: dict[str, Any],
	public_key_hex: str | None = None,
	now: int | None = None,
) -> tuple[bool, str]:
	"""Server-side self-check (tests / diagnostics). Desktop remains source of truth."""
	try:
		claims_b64, sig_b64 = cstr(ticket).split(".", 1)
		claims_bytes = _b64url_decode(claims_b64)
		sig_bytes = _b64url_decode(sig_b64)
		pk_hex = cstr(public_key_hex or get_ticket_public_key_hex()).strip()
		public = Ed25519PublicKey.from_public_bytes(bytes.fromhex(pk_hex))
		public.verify(sig_bytes, claims_bytes)
		claims = json.loads(claims_bytes.decode("utf-8"))
	except (InvalidSignature, ValueError, json.JSONDecodeError, TypeError) as exc:
		return False, f"bad_ticket:{type(exc).__name__}"

	now_ts = int(now if now is not None else time.time())
	if int(claims.get("v") or 0) != TICKET_VERSION:
		return False, "version"
	if int(claims.get("exp") or 0) < now_ts:
		return False, "expired"
	checks = {
		"site_id": job.get("site_id"),
		"device_id": job.get("device_id"),
		"job_id": job.get("job_id"),
		"job_type": job.get("job_type"),
		"document_type": job.get("document_type"),
		"document_name": job.get("document_name"),
		"station_id": job.get("station_id"),
		"printer_id": job.get("printer_id"),
		"payload_sha256": (job.get("payload") or {}).get("sha256"),
	}
	for key, expected in checks.items():
		if cstr(claims.get(key)) != cstr(expected):
			return False, f"claim_mismatch:{key}"
	return True, "ok"


def generate_dev_keypair_hex() -> dict[str, str]:
	"""Dev helper only — never expose private key to the browser."""
	private = Ed25519PrivateKey.generate()
	private_hex = private.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()).hex()
	public_hex = private.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
	return {"private_key_hex": private_hex, "public_key_hex": public_hex}


# ---------------------------------------------------------------------------
# Backward-compatible wrappers for older HMAC permit call sites / tests.
# ---------------------------------------------------------------------------

def issue_print_permit(**kwargs) -> dict[str, Any]:
	"""Deprecated shim: build a job-shaped ticket envelope for legacy callers."""
	ticket = issue_print_ticket(
		site_id=kwargs.get("site_id") or "",
		device_id=kwargs.get("device_id") or "",
		job_id=kwargs.get("job_id") or "",
		job_type=kwargs.get("job_type") or "",
		document_type=kwargs.get("document_type") or kwargs.get("doctype") or "",
		document_name=kwargs.get("document_name") or kwargs.get("docname") or "",
		station_id=kwargs.get("station_id") or "receipt",
		printer_id=kwargs.get("printer_id") or "default",
		payload_sha256=kwargs.get("payload_sha256") or ("0" * 64),
		ttl_seconds=kwargs.get("ttl_seconds") or TICKET_TTL_SECONDS,
	)
	return {
		"alg": "Ed25519",
		"print_ticket": ticket,
		"token": ticket,
	}

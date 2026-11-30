"""Compatibility layer — prefer ``nozom_pos.printing.ticket`` for new code.

Historically this module issued HMAC permits. Production NOZOM Print verifies
Ed25519 tickets only; HMAC permits are rejected by the desktop agent.
"""

from __future__ import annotations

from typing import Any

from frappe.utils import cstr

from nozom_pos.printing.ticket import (
	TICKET_TTL_SECONDS as PERMIT_TTL_SECONDS,
)
from nozom_pos.printing.ticket import (
	issue_print_permit,
	issue_print_ticket,
	verify_print_ticket_local,
)


def verify_print_permit(permit: dict[str, Any] | str | None, *, job: dict[str, Any]) -> tuple[bool, str]:
	"""Verify a legacy envelope or raw ticket string against the job."""
	if isinstance(permit, dict):
		ticket = cstr(permit.get("print_ticket") or permit.get("token") or "")
		if not ticket:
			return False, "missing_permit"
		return verify_print_ticket_local(ticket, job=job)
	if isinstance(permit, str) and permit.strip():
		return verify_print_ticket_local(permit, job=job)
	return False, "missing_permit"


__all__ = [
	"PERMIT_TTL_SECONDS",
	"issue_print_permit",
	"issue_print_ticket",
	"verify_print_permit",
]

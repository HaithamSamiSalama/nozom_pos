# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Offline Jinja compatibility analysis for POS print formats.

Does NOT claim arbitrary custom Jinja support. Templates that use forbidden
constructs are reported as OFFLINE_PRINT_FORMAT_UNSUPPORTED.
"""

from __future__ import annotations

import hashlib
import re
from typing import Any

SUPPORTED_BLOCK_TAGS = {
	"if",
	"elif",
	"else",
	"endif",
	"for",
	"endfor",
	"set",
}

# Constructs that require full Frappe Jinja / Python and cannot be interpreted offline.
FORBIDDEN_PATTERNS: list[tuple[str, str]] = [
	(r"\{%\s*include\b", "include"),
	(r"\{%\s*extends\b", "extends"),
	(r"\{%\s*import\b", "import"),
	(r"\{%\s*from\b", "from_import"),
	(r"\{%\s*macro\b", "macro"),
	(r"\{%\s*call\b", "call"),
	(r"\{%\s*block\b", "block"),
	(r"\{%\s*with\b", "with"),
	(r"\{%\s*filter\b", "filter_block"),
	(r"\{%\s*raw\b", "raw"),
	(r"\{\{\s*.*__\w+", "dunder_access"),
	(r"\{%\s*.*__\w+", "dunder_access"),
	(r"\beval\s*\(", "eval"),
	(r"\bexec\s*\(", "exec"),
	(r"\b__import__\b", "import_builtin"),
	(r"\brequest\b", "request_object"),
	(r"\bfrappe\.", "frappe_runtime"),
	(r"\bcycle\b", "cycle"),
]


# Helpers the offline renderer implements (or that prep resolves statically).
KNOWN_HELPERS = {
	"get_pos_profile_print_logo",
	"get_pos_profile_print_logo_max_height",
	"get_company_tax_id",
	"get_cashier_name",
	"format_address_plain",
	"payment_status_key",
	"get_receipt_remaining_formatted",
	"is_safe_location_url",
	"get_delivery_location_qr_img",
	"get_delivery_location_qr_svg",
	"get_delivery_location_qr_png_bytes",
}


def template_revision(html: str | None, css: str | None, modified: Any = None) -> str:
	payload = f"{modified or ''}\n{html or ''}\n{css or ''}".encode("utf-8")
	return hashlib.sha256(payload).hexdigest()[:32]


def analyze_template(html: str | None, *, role: str = "receipt") -> dict[str, Any]:
	"""Return compatibility report for offline rendering."""
	src = html or ""
	unsupported: list[dict[str, str]] = []

	for pattern, code in FORBIDDEN_PATTERNS:
		if re.search(pattern, src, flags=re.IGNORECASE | re.DOTALL):
			unsupported.append({"code": code, "reason": f"Forbidden construct: {code}"})

	# Unknown block tags
	for match in re.finditer(r"\{%\s*([a-zA-Z_]+)", src):
		tag = match.group(1).lower()
		if tag not in SUPPORTED_BLOCK_TAGS:
			unsupported.append(
				{"code": f"unsupported_tag_{tag}", "reason": f"Unsupported Jinja tag: {tag}"}
			)

	# Unknown helper calls (function-like)
	for match in re.finditer(r"\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(", src):
		name = match.group(1)
		# Skip common filters / builtins / methods
		if name in (
			"format",
			"range",
			"len",
			"int",
			"float",
			"str",
			"abs",
			"min",
			"max",
			"round",
			"replace",
			"get_formatted",
			"get",
		):
			continue
		if name.startswith(("item", "row", "doc", "print_", "addr_", "company", "customer")):
			continue
		if name not in KNOWN_HELPERS and name not in {"set"}:
			# Heuristic: only flag if used as free function in expression context
			# (already matched). Allow Jinja tests like defined/undefined via filters only.
			if name in ("defined", "undefined", "none", "true", "false", "True", "False", "None"):
				continue
			# Many template locals — only reject clearly server-ish names
			if name.startswith(("frappe", "erpnext", "web", "session", "db_")):
				unsupported.append(
					{
						"code": f"unknown_helper_{name}",
						"reason": f"Unsupported helper: {name}",
					}
				)

	# Deduplicate
	seen = set()
	unique = []
	for item in unsupported:
		key = item["code"]
		if key in seen:
			continue
		seen.add(key)
		unique.append(item)

	ok = len(unique) == 0
	return {
		"ok": ok,
		"role": role,
		"unsupported": unique,
		"error_code": None if ok else "OFFLINE_PRINT_FORMAT_UNSUPPORTED",
	}


def normalize_for_offline(html: str | None) -> str:
	"""Lightweight normalization — keep HTML/CSS intact; no design substitution."""
	return html or ""

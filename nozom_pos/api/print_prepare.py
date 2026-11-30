# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Authorized local-first print package preparation.

Loads authoritative Print Format documents from the database (not fixture copies).
Never overwrites customer-selected formats. Never caches secrets/keys/tokens.
Packages include printview styling deps so Browser/Windows online+offline share
one local rendering pipeline with no remote assets at print time.

Stage 47: Jinja-safe asset embedding, shared revision fingerprint, quiet File lookup.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
from typing import Any
from urllib.parse import urlparse

import frappe
from frappe import _
from frappe.utils import cint, cstr, get_system_timezone, get_url

from nozom_pos.printing.methods import normalize_printing_method
from nozom_pos.printing.offline_jinja import analyze_template, normalize_for_offline, template_revision
from nozom_pos.print_utils import (
	get_cashier_name,
	get_company_tax_id,
	get_pos_profile_print_logo,
	get_pos_profile_print_logo_max_height,
)
from nozom_pos.printing_setup import KITCHEN_FORMAT, RECEIPT_FORMAT

BILINGUAL_LANGS = ("en", "ar")

# Bump when revision input schema / renderer contract changes.
PACKAGE_SCHEMA_VERSION = "47.1"
RENDERER_VERSION = "offline_jinja_v47"


def _authorize(pos_profile: str) -> dict[str, Any]:
	user = frappe.session.user
	if not user or user == "Guest":
		frappe.throw(_("Authentication required."), frappe.AuthenticationError)

	pos_profile = cstr(pos_profile).strip()
	if not pos_profile:
		frappe.throw(_("POS Profile is required."), frappe.ValidationError)

	if not frappe.db.exists("POS Profile", pos_profile):
		frappe.throw(_("POS Profile {0} not found.").format(pos_profile))

	if not frappe.has_permission("POS Profile", "read", doc=pos_profile):
		frappe.throw(
			_("Not permitted to use POS Profile {0}.").format(pos_profile),
			frappe.PermissionError,
		)

	company = cstr(frappe.db.get_value("POS Profile", pos_profile, "company") or "").strip()
	if not company:
		frappe.throw(_("POS Profile has no company."), frappe.ValidationError)

	site = cstr(getattr(frappe.local, "site", None) or "")
	return {
		"user": user,
		"company": company,
		"pos_profile": pos_profile,
		"site": site,
	}


def _load_print_format(name: str) -> dict[str, Any] | None:
	name = cstr(name).strip()
	if not name or not frappe.db.exists("Print Format", name):
		return None
	row = frappe.db.get_value(
		"Print Format",
		name,
		[
			"name",
			"html",
			"css",
			"doc_type",
			"default_print_language",
			"margin_top",
			"margin_bottom",
			"margin_left",
			"margin_right",
			"page_number",
			"font_size",
			"font",
			"custom_format",
			"print_format_type",
			"disabled",
			"modified",
		],
		as_dict=True,
	)
	if not row or cint(row.disabled):
		return None
	return row


def _same_site_host(url: str) -> bool:
	try:
		site_url = get_url()
		a = urlparse(url)
		b = urlparse(site_url)
		if not a.scheme or not a.netloc:
			return False
		return a.scheme in ("http", "https") and a.netloc.lower() == (b.netloc or "").lower()
	except Exception:
		return False


def _contains_jinja(value: str) -> bool:
	return bool(re.search(r"\{\{|\{%|\{#", cstr(value or "")))


def _normalize_file_path(file_url: str) -> str:
	url = cstr(file_url).strip()
	if not url:
		return ""
	if url.startswith(("http://", "https://")):
		if not _same_site_host(url):
			return ""
		url = urlparse(url).path or ""
	if not url.startswith("/"):
		url = "/" + url
	if ".." in url or url.startswith("//"):
		return ""
	return url


def _file_row_for_url(file_url: str) -> dict[str, Any] | None:
	"""Quiet File lookup — never raises DoesNotExist / message-log dialogs."""
	path = _normalize_file_path(file_url)
	if not path or _contains_jinja(path):
		return None
	try:
		row = frappe.db.get_value(
			"File",
			{"file_url": path},
			["name", "file_url", "is_private", "modified", "file_size", "content_hash", "owner"],
			as_dict=True,
		)
		return row
	except Exception:
		return None


def _user_can_read_file(row: dict[str, Any] | None) -> bool:
	if not row:
		return False
	# Public files are readable; private require File read permission on the doc.
	if not cint(row.get("is_private")):
		return True
	try:
		return bool(frappe.has_permission("File", "read", doc=row.get("name")))
	except Exception:
		return False


def _read_authorized_file_bytes(file_url: str) -> tuple[bytes | None, dict[str, Any] | None, str | None]:
	"""Return (content, file_row, error_code). Quiet on optional missing files."""
	if not cstr(file_url).strip() or _contains_jinja(file_url):
		return None, None, "jinja_or_empty"

	if cstr(file_url).startswith("data:"):
		# Already embedded — no File row.
		try:
			header, b64 = cstr(file_url).split(",", 1)
			return base64.b64decode(b64), None, None
		except Exception:
			return None, None, "bad_data_uri"

	path = _normalize_file_path(file_url)
	if not path:
		return None, None, "unsafe_or_remote"

	row = _file_row_for_url(path)
	if not row:
		# Optional asset missing — no Frappe dialog, no get_doc throw.
		return None, None, "missing_file"

	if not _user_can_read_file(row):
		return None, row, "unauthorized_file"

	content = None
	try:
		# Prefer File.get_content via cached doc only when authorized.
		file_doc = frappe.get_doc("File", row.name)
		content = file_doc.get_content()
	except Exception:
		content = None

	if content is None:
		return None, row, "unreadable_file"

	if isinstance(content, str):
		content = content.encode("utf-8")
	return content, row, None


def _bytes_to_data_uri(content: bytes, file_url: str) -> str:
	lower = cstr(file_url).lower()
	mime = "image/png"
	if lower.endswith(".jpg") or lower.endswith(".jpeg") or "image/jpeg" in lower:
		mime = "image/jpeg"
	elif lower.endswith(".gif") or "image/gif" in lower:
		mime = "image/gif"
	elif lower.endswith(".webp") or "image/webp" in lower:
		mime = "image/webp"
	elif lower.endswith(".svg") or "image/svg" in lower:
		mime = "image/svg+xml"
	elif lower.endswith(".woff2"):
		mime = "font/woff2"
	elif lower.endswith(".woff"):
		mime = "font/woff"
	elif lower.endswith(".ttf"):
		mime = "font/ttf"
	elif cstr(file_url).startswith("data:") and ";" in file_url:
		return cstr(file_url)
	b64 = base64.b64encode(content).decode("ascii")
	return f"data:{mime};base64,{b64}"


def _read_file_as_data_uri(file_url: str) -> str:
	"""SSRF-safe optional asset materialization. Never throws File-not-found dialogs."""
	content, _row, _err = _read_authorized_file_bytes(file_url)
	if not content:
		return ""
	return _bytes_to_data_uri(content, file_url)


def _is_embeddable_static_src(url: str) -> bool:
	url = cstr(url).strip()
	if not url or url.startswith("#") or url.startswith("data:"):
		return False
	if _contains_jinja(url):
		return False
	# Do not treat javascript/mailto as assets.
	if re.match(r"^(javascript|mailto|tel):", url, flags=re.IGNORECASE):
		return False
	# Absolute remote non-same-site — not embeddable.
	if url.startswith(("http://", "https://")) and not _same_site_host(url):
		return False
	return True


def _embed_local_assets_in_html(html: str) -> tuple[str, dict[str, str]]:
	"""Embed only authorized static image `src` URLs.

	- Preserves dynamic Jinja attribute values untouched.
	- Does not treat `href` as an image asset.
	- Missing optional assets stay as-is without Frappe message dialogs.
	"""
	assets: dict[str, str] = {}
	if not html:
		return "", assets

	def repl(match: re.Match) -> str:
		raw = match.group(1) or ""
		url = raw.strip()
		if not _is_embeddable_static_src(url):
			# Preserve Jinja / non-static attrs exactly.
			return match.group(0)
		data = _read_file_as_data_uri(url)
		if not data:
			# Optional missing — leave original static URL (or empty remote already blocked).
			return match.group(0)
		assets[url] = data
		return match.group(0).replace(raw, data)

	# src only — never href-as-image.
	out = re.sub(
		r"""src\s*=\s*["']([^"']+)["']""",
		repl,
		html,
		flags=re.IGNORECASE,
	)
	return out, assets


def _strip_remote_imports(css: str) -> str:
	css = cstr(css or "")
	css = re.sub(r"@import\s+url\([^)]+\)\s*;?", "", css, flags=re.IGNORECASE)
	css = re.sub(
		r"url\(\s*[\"']?https?://[^)]+[\"']?\s*\)",
		'url("")',
		css,
		flags=re.IGNORECASE,
	)
	return css


def _offline_font_css() -> str:
	return (
		"/* nozom local-first fonts — no remote assets */\n"
		".print-format, .print-format :is(div, span, td, th, p, h1, h2, h3, h4, b, strong) {\n"
		'  font-family: Arial, "Noto Sans Arabic", "Segoe UI", Tahoma, sans-serif;\n'
		"}\n"
	)


def _render_printview_style(fmt: dict[str, Any] | None) -> str:
	css = ""
	try:
		from frappe.www.printview import get_print_style

		pf_doc = None
		if fmt and fmt.get("name"):
			try:
				pf_doc = frappe.get_doc("Print Format", fmt["name"])
			except Exception:
				pf_doc = None
		css = get_print_style(None, pf_doc) or ""
	except Exception:
		try:
			print_settings = frappe.get_cached_doc("Print Settings")
			margins = "15mm"
			if fmt:
				margins = " ".join(
					[
						f"{flt_or(fmt.get('margin_top'), 15)}mm",
						f"{flt_or(fmt.get('margin_right'), 15)}mm",
						f"{flt_or(fmt.get('margin_bottom'), 15)}mm",
						f"{flt_or(fmt.get('margin_left'), 15)}mm",
					]
				)
			css = frappe.get_template("templates/styles/standard.css").render(
				{
					"print_settings": print_settings,
					"print_style": cstr(getattr(print_settings, "print_style", "") or ""),
					"font": "",
					"page_margin": margins,
				}
			)
		except Exception:
			css = ""

	return _offline_font_css() + "\n" + _strip_remote_imports(css)


def _letterhead_bundle(letter_head_name: str) -> dict[str, Any]:
	name = cstr(letter_head_name or "").strip()
	empty_rev = hashlib.sha256(b"").hexdigest()[:16]
	if not name or not frappe.db.exists("Letter Head", name):
		return {
			"name": "",
			"content": "",
			"footer": "",
			"assets": {},
			"revision": empty_rev,
			"modified": "",
		}
	row = frappe.db.get_value(
		"Letter Head",
		name,
		["name", "content", "footer", "disabled", "modified"],
		as_dict=True,
	)
	if not row or cint(row.get("disabled")):
		return {
			"name": name,
			"content": "",
			"footer": "",
			"assets": {},
			"revision": hashlib.sha256(name.encode()).hexdigest()[:16],
			"modified": "",
		}
	# Preserve dynamic Jinja; embed only static src assets.
	content, assets_a = _embed_local_assets_in_html(cstr(row.get("content") or ""))
	footer, assets_b = _embed_local_assets_in_html(cstr(row.get("footer") or ""))
	assets = {**assets_a, **assets_b}
	rev = hashlib.sha256(
		f"{row.get('modified') or ''}\n{content}\n{footer}".encode("utf-8")
	).hexdigest()[:32]
	return {
		"name": name,
		"content": content,
		"footer": footer,
		"assets": assets,
		"modified": cstr(row.get("modified") or ""),
		"revision": rev,
	}


def _print_settings_snapshot() -> dict[str, Any]:
	try:
		ps = frappe.get_cached_doc("Print Settings")
		return {
			"print_style": cstr(getattr(ps, "print_style", "") or ""),
			"font": cstr(getattr(ps, "font", "") or ""),
			"font_size": flt_or(getattr(ps, "font_size", None), 0),
			"pdf_page_size": cstr(getattr(ps, "pdf_page_size", "") or ""),
			"page_orientation": cstr(
				getattr(ps, "orientation", "") or getattr(ps, "page_orientation", "") or ""
			),
			"repeat_header_footer": cint(getattr(ps, "repeat_header_footer", 0)),
		}
	except Exception:
		return {
			"print_style": "",
			"font": "",
			"font_size": 0,
			"pdf_page_size": "",
			"page_orientation": "",
			"repeat_header_footer": 0,
		}


def _profile_settings(pos_profile: str) -> dict[str, Any]:
	fields = [
		"print_format",
		"print_format_2",
		"letter_head",
		"nozom_print_logo",
		"nozom_print_logo_size",
		"nozom_printing_method",
		"company",
	]
	if frappe.db.has_column("POS Profile", "print_language"):
		fields.append("print_language")
	row = frappe.db.get_value("POS Profile", pos_profile, fields, as_dict=True) or {}
	receipt = cstr(row.get("print_format") or "").strip() or RECEIPT_FORMAT
	kitchen = cstr(row.get("print_format_2") or "").strip() or KITCHEN_FORMAT
	return {
		"print_format": receipt,
		"print_format_2": kitchen,
		"letter_head": cstr(row.get("letter_head") or "").strip(),
		"nozom_print_logo": cstr(row.get("nozom_print_logo") or "").strip(),
		"nozom_print_logo_size": cint(row.get("nozom_print_logo_size") or 55),
		"nozom_printing_method": normalize_printing_method(row.get("nozom_printing_method")),
		"print_language": cstr(
			row.get("print_language") or frappe.db.get_default("language") or "en"
		).strip(),
		"company": cstr(row.get("company") or "").strip(),
	}


def _date_time_formats() -> dict[str, str]:
	return {
		"date_format": cstr(frappe.db.get_default("date_format") or "yyyy-mm-dd"),
		"time_format": cstr(frappe.db.get_default("time_format") or "HH:mm:ss"),
		"timezone": cstr(get_system_timezone() or "UTC"),
	}


def flt_or(value, default=0.0):
	from frappe.utils import flt

	if value is None or value == "":
		return float(default)
	return float(flt(value))


def _normalize_lang(lang: str | None) -> str:
	lang = cstr(lang or "en").strip().lower()
	if lang.startswith("ar"):
		return "ar"
	return "en"


def _layout_direction(lang: str) -> str:
	lang = cstr(lang or "en").lower()
	if lang.startswith("ar") or lang in ("he", "fa", "ur"):
		return "rtl"
	return "ltr"


def _sha256_hex(data: bytes | str) -> str:
	if isinstance(data, str):
		data = data.encode("utf-8")
	return hashlib.sha256(data).hexdigest()


def _resolve_logo_bundle(pos_profile: str, company: str) -> dict[str, Any]:
	"""Resolve POS Profile logo with Company logo fallback. Quiet on optional miss."""
	max_height = get_pos_profile_print_logo_max_height(pos_profile)
	raw_profile = cstr(
		frappe.db.get_value("POS Profile", pos_profile, "nozom_print_logo") or ""
	).strip()
	# Prefer helper URL (absolute same-site) when profile logo configured.
	profile_url = get_pos_profile_print_logo(pos_profile) if raw_profile else ""
	company_raw = ""
	try:
		company_raw = cstr(frappe.db.get_value("Company", company, "company_logo") or "").strip()
	except Exception:
		company_raw = ""

	candidates = []
	if profile_url or raw_profile:
		candidates.append(("pos_profile", profile_url or raw_profile, raw_profile))
	if company_raw:
		company_url = (
			company_raw
			if company_raw.startswith(("http://", "https://", "data:"))
			else get_url(company_raw)
		)
		candidates.append(("company", company_url, company_raw))

	for source, url, raw in candidates:
		content, row, err = _read_authorized_file_bytes(url if not url.startswith("data:") else url)
		if err == "unauthorized_file":
			# Required when this is the only/primary configured logo — report later.
			return {
				"source": source,
				"url": url,
				"raw": raw,
				"data_uri": "",
				"max_height": max_height,
				"content_sha256": "",
				"file_modified": cstr(row.get("modified") if row else ""),
				"file_size": cint(row.get("file_size") if row else 0),
				"file_content_hash": cstr(row.get("content_hash") if row else ""),
				"error": "unauthorized_file",
				"required": source == "pos_profile",
			}
		if not content:
			continue
		data_uri = _bytes_to_data_uri(content, url)
		content_sha = _sha256_hex(content)
		return {
			"source": source,
			"url": url,
			"raw": raw,
			"data_uri": data_uri,
			"max_height": max_height,
			"content_sha256": content_sha,
			"file_modified": cstr(row.get("modified") if row else ""),
			"file_size": cint(row.get("file_size") if row else len(content)),
			"file_content_hash": cstr(row.get("content_hash") if row else "") or content_sha,
			"error": None,
			"required": False,
		}

	# No logo configured — optional.
	return {
		"source": "none",
		"url": "",
		"raw": "",
		"data_uri": "",
		"max_height": max_height,
		"content_sha256": "",
		"file_modified": "",
		"file_size": 0,
		"file_content_hash": "",
		"error": None,
		"required": False,
	}


def _logo_revision_identity(logo: dict[str, Any]) -> str:
	"""Full logo identity for revision — never truncated base64."""
	return "|".join(
		[
			cstr(logo.get("source") or ""),
			cstr(logo.get("raw") or ""),
			cstr(logo.get("url") or ""),
			cstr(logo.get("max_height") or ""),
			cstr(logo.get("file_modified") or ""),
			cstr(logo.get("file_size") or 0),
			cstr(logo.get("file_content_hash") or ""),
			cstr(logo.get("content_sha256") or ""),
			cstr(logo.get("error") or ""),
		]
	)


def _stable_json(value: Any) -> str:
	return json.dumps(value, sort_keys=True, default=str, separators=(",", ":"))


def compute_package_revision(parts: dict[str, Any]) -> str:
	"""Canonical revision algorithm shared by prepare + check_print_revisions."""
	ordered_keys = [
		"schema_version",
		"renderer_version",
		"language",
		"invoice_doctype",
		"receipt_revision",
		"kitchen_revision",
		"receipt_modified",
		"kitchen_modified",
		"receipt_style_sha",
		"kitchen_style_sha",
		"logo_identity",
		"letterhead_revision",
		"letterhead_assets_sha",
		"print_settings",
		"printing_method",
		"company_tax_id",
		"cashier_display_name",
		"currency",
		"currency_precision",
		"date_format",
		"time_format",
		"timezone",
		"fonts",
	]
	payload = []
	for key in ordered_keys:
		payload.append(f"{key}={cstr(parts.get(key) or '')}")
	return _sha256_hex("\n".join(payload))[:40]


def _build_format_entry(fmt: dict[str, Any], *, role: str, print_style: str) -> dict[str, Any]:
	html = normalize_for_offline(fmt.get("html"))
	html, html_assets = _embed_local_assets_in_html(html)
	css = cstr(fmt.get("css") or "")
	compat = analyze_template(html, role=role)
	rev = template_revision(html, css + "\n" + print_style, fmt.get("modified"))
	return {
		"name": fmt.get("name"),
		"role": role,
		"doc_type": fmt.get("doc_type"),
		"html": html,
		"css": css,
		"print_style": print_style,
		"assets": html_assets,
		"revision": rev,
		"modified": cstr(fmt.get("modified") or ""),
		"default_print_language": cstr(fmt.get("default_print_language") or "en"),
		"margins": {
			"top": flt_or(fmt.get("margin_top"), 2),
			"bottom": flt_or(fmt.get("margin_bottom"), 2),
			"left": flt_or(fmt.get("margin_left"), 2),
			"right": flt_or(fmt.get("margin_right"), 2),
		},
		"page_number": cstr(fmt.get("page_number") or "Hide"),
		"font_size": cint(fmt.get("font_size") or 14),
		"font": cstr(fmt.get("font") or ""),
		"print_format_type": cstr(fmt.get("print_format_type") or "Jinja"),
		"compatibility": compat,
	}


def _collect_revision_context(
	pos_profile: str,
	*,
	invoice_doctype: str,
	language: str,
	load_logo_bytes: bool = True,
) -> dict[str, Any]:
	"""Shared inputs for prepare + revision check (same algorithm)."""
	auth = _authorize(pos_profile)
	settings = _profile_settings(pos_profile)
	company = auth["company"] or settings["company"]
	lang = _normalize_lang(language)

	receipt_fmt = _load_print_format(settings["print_format"])
	kitchen_fmt = _load_print_format(settings["print_format_2"])
	if not receipt_fmt or not kitchen_fmt:
		return {
			"ok": False,
			"error_code": "PRINT_FORMAT_MISSING",
			"auth": auth,
			"settings": settings,
			"company": company,
			"language": lang,
		}

	receipt_style = _render_printview_style(receipt_fmt)
	kitchen_style = _render_printview_style(kitchen_fmt)
	# Build format entries (Jinja-safe embed) — required for identical receipt/kitchen revisions.
	receipt = _build_format_entry(receipt_fmt, role="receipt", print_style=receipt_style)
	kitchen = _build_format_entry(kitchen_fmt, role="kitchen", print_style=kitchen_style)
	letterhead = _letterhead_bundle(settings["letter_head"])
	print_settings = _print_settings_snapshot()
	formats = _date_time_formats()

	if load_logo_bytes:
		logo = _resolve_logo_bundle(pos_profile, company)
	else:
		# Still resolve (needs content hash for consistency) — logo read is once per check.
		logo = _resolve_logo_bundle(pos_profile, company)

	company_trn = get_company_tax_id(company)
	cashier = get_cashier_name(auth["user"])
	currency = cstr(frappe.get_cached_value("Company", company, "default_currency") or "")
	precision = 2
	try:
		precision = cint(frappe.get_system_settings("currency_precision") or 2)
	except Exception:
		precision = 2

	letterhead_assets_sha = _sha256_hex(_stable_json(letterhead.get("assets") or {}))
	fonts = cstr(print_settings.get("font") or "") + "|" + _offline_font_css()[:80]

	rev_parts = {
		"schema_version": PACKAGE_SCHEMA_VERSION,
		"renderer_version": RENDERER_VERSION,
		"language": lang,
		"invoice_doctype": cstr(invoice_doctype or "POS Invoice"),
		"receipt_revision": receipt["revision"],
		"kitchen_revision": kitchen["revision"],
		"receipt_modified": receipt["modified"],
		"kitchen_modified": kitchen["modified"],
		"receipt_style_sha": _sha256_hex(receipt_style),
		"kitchen_style_sha": _sha256_hex(kitchen_style),
		"logo_identity": _logo_revision_identity(logo),
		"letterhead_revision": letterhead["revision"],
		"letterhead_assets_sha": letterhead_assets_sha,
		"print_settings": _stable_json(print_settings),
		"printing_method": cstr(settings["nozom_printing_method"]),
		"company_tax_id": company_trn,
		"cashier_display_name": cashier,
		"currency": currency,
		"currency_precision": cstr(precision),
		"date_format": formats["date_format"],
		"time_format": formats["time_format"],
		"timezone": formats["timezone"],
		"fonts": fonts,
	}
	package_revision = compute_package_revision(rev_parts)

	return {
		"ok": True,
		"auth": auth,
		"settings": settings,
		"company": company,
		"language": lang,
		"invoice_doctype": cstr(invoice_doctype or "POS Invoice"),
		"receipt": receipt,
		"kitchen": kitchen,
		"receipt_style": receipt_style,
		"kitchen_style": kitchen_style,
		"letterhead": letterhead,
		"print_settings": print_settings,
		"formats": formats,
		"logo": logo,
		"company_trn": company_trn,
		"cashier": cashier,
		"currency": currency,
		"precision": precision,
		"rev_parts": rev_parts,
		"package_revision": package_revision,
	}


def build_print_package(
	pos_profile: str,
	*,
	invoice_doctype: str = "POS Invoice",
	language: str | None = None,
) -> dict[str, Any]:
	lang = _normalize_lang(language)
	ctx = _collect_revision_context(
		pos_profile,
		invoice_doctype=cstr(invoice_doctype) or "POS Invoice",
		language=lang,
		load_logo_bytes=True,
	)
	if not ctx.get("ok"):
		frappe.throw(
			_("Receipt or Kitchen Print Format is missing or disabled."),
			frappe.ValidationError,
		)

	auth = ctx["auth"]
	settings = ctx["settings"]
	company = ctx["company"]
	receipt = ctx["receipt"]
	kitchen = ctx["kitchen"]
	logo = ctx["logo"]
	letterhead = ctx["letterhead"]
	package_revision = ctx["package_revision"]

	# Required logo configured but unauthorized → explicit readiness error (no silent dialog).
	asset_errors = []
	if logo.get("error") == "unauthorized_file" and logo.get("required"):
		asset_errors.append(
			{
				"code": "LOGO_UNAUTHORIZED",
				"message": _("Print logo is not readable for this user."),
			}
		)

	package_id = hashlib.sha256(
		"|".join(
			[
				auth["site"],
				auth["user"],
				company,
				pos_profile,
				ctx["invoice_doctype"],
				lang,
				package_revision,
			]
		).encode("utf-8")
	).hexdigest()[:40]

	compat_ok = receipt["compatibility"]["ok"] and kitchen["compatibility"]["ok"]
	assets = {
		"logo": logo.get("data_uri") or "",
		"company_logo": logo.get("data_uri") if logo.get("source") == "company" else "",
		"letterhead": letterhead.get("assets") or {},
		"receipt": receipt.get("assets") or {},
		"kitchen": kitchen.get("assets") or {},
	}

	return {
		"ok": True,
		"package_id": package_id,
		"package_revision": package_revision,
		"schema_version": PACKAGE_SCHEMA_VERSION,
		"renderer_version": RENDERER_VERSION,
		"scope": {
			"site": auth["site"],
			"user": auth["user"],
			"company": company,
			"pos_profile": pos_profile,
			"invoice_doctype": ctx["invoice_doctype"],
			"language": lang,
		},
		"settings": {
			"print_format": settings["print_format"],
			"print_format_2": settings["print_format_2"],
			"letter_head": settings["letter_head"],
			"nozom_printing_method": settings["nozom_printing_method"],
			"nozom_print_logo_size": settings["nozom_print_logo_size"],
			"print_settings": ctx["print_settings"],
			"defaults": {
				"receipt": RECEIPT_FORMAT,
				"kitchen": KITCHEN_FORMAT,
			},
		},
		"prepared": {
			"company_name": company,
			"company_tax_id": ctx["company_trn"],
			"print_logo_data_uri": logo.get("data_uri") or "",
			"print_logo_url": logo.get("url") if logo.get("data_uri") else "",
			"print_logo_source": logo.get("source") or "none",
			"print_logo_max_height": logo.get("max_height")
			or get_pos_profile_print_logo_max_height(pos_profile),
			"print_logo_content_sha256": logo.get("content_sha256") or "",
			"cashier_display_name": ctx["cashier"],
			"currency": ctx["currency"],
			"currency_precision": ctx["precision"],
			"date_format": ctx["formats"]["date_format"],
			"time_format": ctx["formats"]["time_format"],
			"timezone": ctx["formats"]["timezone"],
			"language": lang,
			"layout_direction": _layout_direction(lang),
			"letterhead_html": letterhead.get("content") or "",
			"letterhead_footer": letterhead.get("footer") or "",
			"page_orientation": ctx["print_settings"].get("page_orientation") or "Portrait",
			"pdf_page_size": ctx["print_settings"].get("pdf_page_size") or "",
		},
		"assets": assets,
		"asset_errors": asset_errors,
		"letterhead": letterhead,
		"receipt": receipt,
		"kitchen": kitchen,
		"compatibility": {
			"ok": compat_ok and not asset_errors,
			"receipt": receipt["compatibility"],
			"kitchen": kitchen["compatibility"],
			"asset_errors": asset_errors,
			"error_code": (
				None
				if compat_ok and not asset_errors
				else ("PRINT_ASSET_ERROR" if asset_errors else "OFFLINE_PRINT_FORMAT_UNSUPPORTED")
			),
		},
		"nozom_print": {
			"online_supported": True,
			"offline_agent_supported": False,
			"reason": _(
				"NOZOM Print requires online entitlement checks and server-signed Ed25519 tickets. "
				"Secure offline agent printing is a separate integration requirement and is not "
				"supported by the current protocol. Private keys are never stored in the browser."
			),
		},
		"prepared_at": frappe.utils.now_datetime().isoformat(),
	}


@frappe.whitelist()
def prepare_print_package(
	pos_profile: str,
	invoice_doctype: str = "POS Invoice",
	language: str | None = None,
):
	"""Whitelist: build authorized local print package for a POS Profile + language."""
	return build_print_package(
		pos_profile,
		invoice_doctype=cstr(invoice_doctype) or "POS Invoice",
		language=language,
	)


@frappe.whitelist()
def prepare_print_packages(pos_profile: str, invoice_doctype: str = "POS Invoice"):
	"""Build AR + EN packages in one authorized call (no Print Formats button / no polling)."""
	# Clear any stale message log entries from prior requests in this worker — we never
	# suppress globally; we simply avoid raising File-not-found during asset prep.
	packages = {}
	for lang in BILINGUAL_LANGS:
		packages[lang] = build_print_package(
			pos_profile,
			invoice_doctype=cstr(invoice_doctype) or "POS Invoice",
			language=lang,
		)
	return {
		"ok": True,
		"languages": list(BILINGUAL_LANGS),
		"packages": packages,
		"receipt_revision": packages["en"]["receipt"]["revision"],
		"kitchen_revision": packages["en"]["kitchen"]["revision"],
		"package_revision": packages["en"]["package_revision"],
		"schema_version": PACKAGE_SCHEMA_VERSION,
	}


@frappe.whitelist()
def check_print_revisions(
	pos_profile: str,
	receipt_revision: str = "",
	kitchen_revision: str = "",
	package_revision: str = "",
	language: str | None = None,
	invoice_doctype: str = "POS Invoice",
):
	"""Lightweight revision check using the SAME algorithm as prepare_print_package."""
	lang = _normalize_lang(language or "en")
	ctx = _collect_revision_context(
		pos_profile,
		invoice_doctype=cstr(invoice_doctype) or "POS Invoice",
		language=lang,
		load_logo_bytes=True,
	)
	if not ctx.get("ok"):
		return {"ok": False, "changed": True, "error_code": ctx.get("error_code") or "PRINT_FORMAT_MISSING"}

	pkg_rev = ctx["package_revision"]
	r_rev = ctx["receipt"]["revision"]
	k_rev = ctx["kitchen"]["revision"]

	if package_revision:
		changed = cstr(package_revision) != pkg_rev
	else:
		changed = cstr(receipt_revision) != r_rev or cstr(kitchen_revision) != k_rev

	auth = ctx["auth"]
	settings = ctx["settings"]
	return {
		"ok": True,
		"changed": changed,
		"receipt_revision": r_rev,
		"kitchen_revision": k_rev,
		"package_revision": pkg_rev,
		"schema_version": PACKAGE_SCHEMA_VERSION,
		"print_format": settings["print_format"],
		"print_format_2": settings["print_format_2"],
		"scope": {
			"site": auth["site"],
			"user": auth["user"],
			"company": auth["company"],
			"pos_profile": pos_profile,
			"invoice_doctype": ctx["invoice_doctype"],
			"language": lang,
		},
	}


@frappe.whitelist()
def get_invoice_print_snapshot(doctype: str, name: str):
	"""Invoice field snapshot for local Browser/Windows rendering (no template payload)."""
	doctype = cstr(doctype).strip() or "POS Invoice"
	name = cstr(name).strip()
	if not name:
		frappe.throw(_("Invoice name is required."), frappe.ValidationError)
	if not frappe.has_permission(doctype, "read", doc=name):
		frappe.throw(_("Not permitted."), frappe.PermissionError)

	doc = frappe.get_doc(doctype, name)
	items = []
	for row in doc.get("items") or []:
		items.append(
			{
				"item_code": row.get("item_code"),
				"item_name": row.get("item_name"),
				"qty": row.get("qty"),
				"rate": row.get("rate"),
				"price_list_rate": row.get("price_list_rate"),
				"amount": row.get("amount"),
				"discount_percentage": row.get("discount_percentage"),
				"discount_amount": row.get("discount_amount"),
				"notes": row.get("notes"),
				"serial_no": row.get("serial_no"),
				"uom": row.get("uom"),
			}
		)
	taxes = []
	for t in doc.get("taxes") or []:
		taxes.append(
			{
				"account_head": t.get("account_head"),
				"charge_type": t.get("charge_type"),
				"rate": t.get("rate"),
				"tax_amount": t.get("tax_amount"),
				"tax_amount_after_discount_amount": t.get("tax_amount_after_discount_amount"),
				"included_in_print_rate": t.get("included_in_print_rate"),
			}
		)
	payments = []
	for p in doc.get("payments") or []:
		payments.append(
			{
				"mode_of_payment": p.get("mode_of_payment"),
				"amount": p.get("amount"),
				"account": p.get("account"),
				"type": p.get("type"),
			}
		)

	return {
		"ok": True,
		"tx": {
			"server_name": doc.name,
			"server_doctype": doc.doctype,
			"invoice_doctype": doc.doctype,
			"status": "SYNCED",
			"company": doc.get("company"),
			"pos_profile": doc.get("pos_profile"),
			"customer": doc.get("customer"),
			"customer_name": doc.get("customer_name"),
			"tax_id": doc.get("tax_id"),
			"user": doc.get("owner"),
			"owner": doc.get("owner"),
			"nozom_order_number": doc.get("nozom_order_number"),
			"posting_date": cstr(doc.get("posting_date") or ""),
			"posting_time": cstr(doc.get("posting_time") or ""),
			"currency": doc.get("currency"),
			"net_total": doc.get("net_total"),
			"total_taxes_and_charges": doc.get("total_taxes_and_charges"),
			"grand_total": doc.get("grand_total"),
			"rounded_total": doc.get("rounded_total"),
			"discount_amount": doc.get("discount_amount"),
			"additional_discount_percentage": doc.get("additional_discount_percentage"),
			"paid_amount": doc.get("paid_amount"),
			"change_amount": doc.get("change_amount"),
			"outstanding_amount": doc.get("outstanding_amount"),
			"order_notes": doc.get("order_notes"),
			"address_display": doc.get("address_display"),
			"shipping_address": doc.get("shipping_address"),
			"nozom_address_title_snapshot": doc.get("nozom_address_title_snapshot"),
			"nozom_recipient_name_snapshot": doc.get("nozom_recipient_name_snapshot"),
			"nozom_customer_phone_snapshot": doc.get("nozom_customer_phone_snapshot"),
			"contact_mobile": doc.get("contact_mobile"),
			"nozom_delivery_location_link_snapshot": doc.get("nozom_delivery_location_link_snapshot"),
			"is_return": cint(doc.get("is_return")),
			"letter_head": doc.get("letter_head"),
			"items": items,
			"taxes": taxes,
			"payments": payments,
		},
	}

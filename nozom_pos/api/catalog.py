# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""POS catalog snapshot API — Stage 05 + Stage 07 integrity hardening.

Eligibility is independent of stock availability. Stock qty is included for
display only and does not participate in master catalog revisions.
"""

from __future__ import annotations

import hashlib
from typing import Any

import frappe
from frappe import _
from frappe.utils import cint, flt, now_datetime

from erpnext.accounts.doctype.pos_profile.pos_profile import get_child_nodes
from erpnext.stock.get_item_details import get_conversion_factor

CATALOG_SCHEMA_VERSION = 2
DEFAULT_PAGE_LENGTH = 100
MAX_PAGE_LENGTH = 200


# ---------------------------------------------------------------------------
# Pure helpers (unit-testable without a live database)
# ---------------------------------------------------------------------------


def clamp_page_length(page_length: int | None) -> int:
	value = cint(page_length) if page_length is not None else DEFAULT_PAGE_LENGTH
	if value <= 0:
		value = DEFAULT_PAGE_LENGTH
	return min(value, MAX_PAGE_LENGTH)


def normalize_start(start: int | None) -> int:
	value = cint(start) if start is not None else 0
	return max(0, value)


def page_has_more(total_count: int, start: int, page_length: int, page_item_count: int) -> bool:
	if total_count <= 0:
		return False
	if page_item_count <= 0:
		return False
	return (start + page_item_count) < total_count


def is_received_count_complete(received_count: int, total_count: int, has_more: bool) -> bool:
	if has_more:
		return False
	return cint(received_count) == cint(total_count)


def cstr_safe(value: Any) -> str:
	if value is None:
		return ""
	return str(value).strip()


def encode_key_part(value: Any) -> str:
	"""Collision-safe path segment matching JS encodeURIComponent + !'()* encoding."""
	from urllib.parse import quote

	# encodeURIComponent leaves -_.!~*'() unencoded; JS then encodes !'()*.
	encoded = quote(cstr_safe(value), safe="-_.!~*'()")
	for ch in ("!", "'", "(", ")", "*"):
		encoded = encoded.replace(ch, f"%{ord(ch):02X}")
	return encoded


def build_scope_key(
	*,
	site: str,
	user: str,
	company: str,
	pos_profile: str,
	warehouse: str,
	price_list: str,
) -> str:
	"""Collision-safe structured scope key — must match JS catalog_snapshot.scope_key."""
	return "!".join(
		[
			"v1",
			encode_key_part(site),
			encode_key_part(user),
			encode_key_part(company),
			encode_key_part(pos_profile),
			encode_key_part(warehouse),
			encode_key_part(price_list),
		]
	)


def filter_ancestor_groups(all_groups: list[dict[str, Any]], permitted_names: set[str]) -> list[dict[str, Any]]:
	"""Return permitted groups plus ancestors needed for nested parent links.

	An empty permitted set means a restricted-empty result (no groups), not
	"return everything".
	"""
	if not permitted_names:
		return []

	by_name = {cstr_safe(g.get("name")): g for g in (all_groups or []) if g.get("name")}
	selected: dict[str, dict[str, Any]] = {}

	for name in permitted_names:
		current = name
		guard = 0
		while current and current not in selected and guard < 64:
			row = by_name.get(current)
			if not row:
				break
			selected[current] = row
			current = cstr_safe(row.get("parent_item_group"))
			guard += 1

	return sorted(selected.values(), key=lambda g: (cint(g.get("lft")), cstr_safe(g.get("name"))))


def select_selling_uom_and_price(item: dict[str, Any], item_prices: list[dict[str, Any]]) -> dict[str, Any]:
	"""Preserve ERPNext POS get_items price / UOM selection semantics.

	Does not invent price 0. Conversion is applied only when a real factor exists.
	"""
	prices = list(item_prices or [])
	stock_uom = item.get("stock_uom")
	sales_uom = item.get("sales_uom")
	conversion_factor = item.get("conversion_factor")
	conversion_missing = bool(item.get("conversion_missing"))

	stock_uom_price = next((d for d in prices if d.get("uom") == stock_uom), None)
	item_uom = stock_uom
	item_uom_price = stock_uom_price

	if sales_uom and sales_uom != stock_uom:
		item_uom = sales_uom
		sales_uom_price = next((d for d in prices if d.get("uom") == sales_uom), None)
		if sales_uom_price:
			item_uom_price = sales_uom_price
		else:
			item_uom_price = stock_uom_price

	if prices and not item_uom_price:
		item_uom = prices[0].get("uom")
		item_uom_price = prices[0]

	price_list_rate = None
	currency = None
	batch_no = ""
	if item_uom_price:
		price_list_rate = item_uom_price.get("price_list_rate")
		currency = item_uom_price.get("currency")
		batch_no = item_uom_price.get("batch_no") or ""
		if item_uom and item_uom != item_uom_price.get("uom"):
			if conversion_missing or conversion_factor is None:
				price_list_rate = None
			else:
				price_list_rate = flt(price_list_rate) * flt(conversion_factor)

	return {
		"uom": item_uom,
		"price_list_rate": price_list_rate,
		"currency": currency,
		"batch_no": batch_no,
		"conversion_factor": None if conversion_missing else conversion_factor,
		"conversion_missing": conversion_missing,
	}


def build_revision_token(parts: list[Any]) -> str:
	payload = "|".join(cstr_safe(p) for p in parts)
	return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:40]


def scopes_match(expected: dict[str, Any], actual: dict[str, Any], fields: list[str] | None = None) -> bool:
	keys = fields or ["site", "user", "company", "pos_profile", "warehouse", "price_list"]
	for key in keys:
		if cstr_safe(expected.get(key)) != cstr_safe(actual.get(key)):
			return False
	return True


# ---------------------------------------------------------------------------
# Auth / profile
# ---------------------------------------------------------------------------


def check_pos_profile_access(pos_profile: str) -> None:
	"""Mirror ERPNext POS entitlement: select-or-read against the named profile."""
	ptype = "select" if frappe.only_has_select_perm("POS Profile") else "read"
	if isinstance(pos_profile, str) and pos_profile:
		frappe.has_permission("POS Profile", ptype, doc=pos_profile, throw=True)
	else:
		frappe.throw(_("POS Profile is required."), frappe.PermissionError)


def _assert_profile_user_assignment(profile: Any) -> None:
	"""When a profile lists applicable users, the session user must be included."""
	rows = profile.get("applicable_for_users") or []
	if not rows:
		return
	user = cstr_safe(frappe.session.user)
	if user in ("Administrator", "Guest"):
		# Administrator may manage catalogs; Guest never sells.
		if user == "Guest":
			frappe.throw(_("Not permitted."), frappe.PermissionError)
		return
	allowed = {cstr_safe(r.user) for r in rows if cstr_safe(getattr(r, "user", None))}
	if user not in allowed:
		frappe.throw(
			_("User {0} is not assigned to POS Profile {1}.").format(user, profile.name),
			frappe.PermissionError,
		)


def _assert_company_warehouse(profile: Any) -> None:
	company = cstr_safe(profile.company)
	warehouse = cstr_safe(profile.warehouse)
	if company:
		ptype = "select" if frappe.only_has_select_perm("Company") else "read"
		if frappe.db.exists("Company", company):
			frappe.has_permission("Company", ptype, doc=company, throw=True)
	if warehouse:
		ptype = "select" if frappe.only_has_select_perm("Warehouse") else "read"
		if frappe.db.exists("Warehouse", warehouse):
			frappe.has_permission("Warehouse", ptype, doc=warehouse, throw=True)


def _load_profile(pos_profile: str) -> Any:
	if not pos_profile or not frappe.db.exists("POS Profile", pos_profile):
		frappe.throw(_("POS Profile {0} not found.").format(pos_profile), frappe.DoesNotExistError)
	check_pos_profile_access(pos_profile)
	profile = frappe.get_cached_doc("POS Profile", pos_profile)
	_assert_profile_user_assignment(profile)
	_assert_company_warehouse(profile)
	return profile


def _resolve_authorized_price_list(profile: Any, price_list: str | None) -> str:
	"""Only the profile selling price list (or an explicitly blank→default) is authorized."""
	authorized = cstr_safe(profile.selling_price_list)
	requested = cstr_safe(price_list)
	if not authorized:
		frappe.throw(_("Selling price list is required for catalog snapshot."))
	if requested and requested != authorized:
		frappe.throw(
			_("Price list {0} is not authorized for POS Profile {1}.").format(requested, profile.name),
			frappe.PermissionError,
		)
	# Price List document permission when present.
	ptype = "select" if frappe.only_has_select_perm("Price List") else "read"
	if frappe.db.exists("Price List", authorized):
		frappe.has_permission("Price List", ptype, doc=authorized, throw=True)
	return authorized


def _canonical_scope(profile: Any, price_list: str) -> dict[str, str]:
	return {
		"site": cstr_safe(getattr(frappe.local, "site", None) or ""),
		"user": cstr_safe(frappe.session.user),
		"company": cstr_safe(profile.company),
		"pos_profile": cstr_safe(profile.name),
		"warehouse": cstr_safe(profile.warehouse),
		"price_list": cstr_safe(price_list),
	}


# ---------------------------------------------------------------------------
# Item-group restriction resolution
# ---------------------------------------------------------------------------


def resolve_item_group_filter(pos_profile: str) -> dict[str, Any]:
	"""Distinguish unrestricted vs restricted-empty vs restricted-nonempty.

	ERPNext `get_item_groups` returns [] for unrestricted. When the profile
	defines item_groups (or user permissions restrict Item Group) an empty
	intersection must remain restricted-empty — never treated as unrestricted.
	"""
	from frappe.core.doctype.user_permission.user_permission import get_permitted_documents
	from erpnext.accounts.doctype.pos_profile.pos_profile import get_permitted_nodes

	profile = frappe.get_cached_doc("POS Profile", pos_profile)
	permitted_nodes = get_permitted_documents("Item Group")
	profile_rows = profile.get("item_groups") or []

	if profile_rows:
		names: list[str] = []
		for row in profile_rows:
			for node in get_child_nodes("Item Group", row.item_group):
				if not permitted_nodes or node.name in permitted_nodes:
					names.append(node.name)
		return {"mode": "restricted", "groups": list(set(names))}

	if permitted_nodes:
		# Expand permitted group nodes the same way ERPNext get_permitted_nodes does.
		return {"mode": "restricted", "groups": list(get_permitted_nodes("Item Group"))}

	# No profile item_groups and no user-permission Item Group docs → unrestricted.
	return {"mode": "unrestricted", "groups": None}


def _group_sql_filter(group_filter: dict[str, Any]) -> tuple[list[str] | None, bool]:
	"""Return (groups_or_None_for_unrestricted, empty_restricted)."""
	if group_filter.get("mode") == "unrestricted":
		return None, False
	groups = list(group_filter.get("groups") or [])
	if not groups:
		return [], True
	return groups, False


# ---------------------------------------------------------------------------
# Revision (stock excluded)
# ---------------------------------------------------------------------------


def _max_modified(doctype: str, filters: dict | list | None = None) -> str:
	"""Fail loudly — revision failures must never be swallowed into a stable empty token."""
	try:
		row = frappe.get_all(
			doctype,
			filters=filters or {},
			fields=["modified"],
			order_by="modified desc",
			limit=1,
			pluck="modified",
		)
		return cstr_safe(row[0]) if row else ""
	except Exception as exc:
		frappe.throw(
			_("Failed to compute catalog revision signal for {0}: {1}").format(doctype, exc)
		)


def _item_permission_sig() -> str:
	"""Deterministic Item user-permission signature for revision + eligibility."""
	from frappe.core.doctype.user_permission.user_permission import get_permitted_documents

	permitted = get_permitted_documents("Item")
	if not permitted:
		return "*"
	return ",".join(sorted(cstr_safe(n) for n in permitted))


def _permitted_item_names() -> set[str] | None:
	"""None = unrestricted; empty set = restricted-empty; else allowed Item names."""
	from frappe.core.doctype.user_permission.user_permission import get_permitted_documents

	permitted = get_permitted_documents("Item")
	if not permitted:
		return None
	return {cstr_safe(n) for n in permitted if cstr_safe(n)}


def _barcode_revision_signals(groups: list[str] | None, empty_restricted: bool) -> tuple[str, str, int]:
	"""Barcode content signals: max modified, content digest seed, count."""
	if empty_restricted:
		return "", "0", 0
	params: dict[str, Any] = {}
	group_clause = ""
	if groups is not None:
		group_clause = "AND item.item_group in %(groups)s"
		params["groups"] = tuple(groups)
	row = frappe.db.sql(
		f"""
		SELECT
			COUNT(*) AS barcode_count,
			COALESCE(MAX(b.modified), '') AS max_modified,
			COALESCE(SUM(CRC32(CONCAT(b.parent, '|', IFNULL(b.barcode, ''), '|', IFNULL(b.uom, '')))), 0) AS content_sig
		FROM `tabItem Barcode` b
		INNER JOIN `tabItem` item ON item.name = b.parent
		WHERE item.disabled = 0
			AND item.has_variants = 0
			AND item.is_sales_item = 1
			AND item.is_fixed_asset = 0
			{group_clause}
		""",
		params,
	)[0]
	return cstr_safe(row[1]), cstr_safe(row[2]), cint(row[0])


def _price_effective_sig(price_list: str) -> str:
	"""Detect actual price validity transitions without unconditional daily churn.

	Does NOT include today's calendar date — a date rollover alone must not
	force a catalog redownload. Instead hash currently-valid price identity
	(count + content checksum + validity bounds present on those rows).
	"""
	today = cstr_safe(frappe.utils.today())
	row = frappe.db.sql(
		"""
		SELECT
			COUNT(*) AS valid_count,
			COALESCE(SUM(CRC32(CONCAT(
				IFNULL(name, ''), '|', IFNULL(item_code, ''), '|', IFNULL(uom, ''), '|',
				IFNULL(price_list_rate, ''), '|', IFNULL(valid_from, ''), '|', IFNULL(valid_upto, '')
			))), 0) AS content_sig,
			COALESCE(MAX(modified), '') AS max_modified
		FROM `tabItem Price`
		WHERE price_list = %(price_list)s
			AND selling = 1
			AND (valid_from IS NULL OR valid_from <= %(today)s)
			AND (valid_upto IS NULL OR valid_upto >= %(today)s)
		""",
		{"price_list": price_list, "today": today},
	)[0]
	# today is used only to evaluate the validity window filter, not as a
	# standalone revision input — identical valid sets keep the same token.
	return "|".join(
		[
			cstr_safe(row[0]),
			cstr_safe(row[1]),
			cstr_safe(row[2]),
		]
	)


def _item_content_sig(groups: list[str] | None, empty_restricted: bool) -> str:
	"""Bounded content signal so deletions/replacements cannot be silently missed."""
	if empty_restricted:
		return "0|0|"
	params: dict[str, Any] = {}
	group_clause = ""
	if groups is not None:
		group_clause = "AND item.item_group in %(groups)s"
		params["groups"] = tuple(groups)
	row = frappe.db.sql(
		f"""
		SELECT
			COUNT(*) AS item_count,
			COALESCE(SUM(CRC32(CONCAT(
				item.name, '|', IFNULL(item.item_name, ''), '|', IFNULL(item.item_group, ''), '|',
				IFNULL(item.disabled, 0), '|', IFNULL(item.stock_uom, ''), '|', IFNULL(item.sales_uom, '')
			))), 0) AS content_sig,
			COALESCE(MAX(item.name), '') AS max_name
		FROM `tabItem` item
		WHERE item.disabled = 0
			AND item.has_variants = 0
			AND item.is_sales_item = 1
			AND item.is_fixed_asset = 0
			{group_clause}
		""",
		params,
	)[0]
	return "|".join([cstr_safe(row[0]), cstr_safe(row[1]), cstr_safe(row[2])])


def compute_eligibility_revision(
	*,
	pos_profile: str,
	group_filter: dict[str, Any],
	profile_modified: str,
) -> str:
	"""Security/eligibility token — separate from ordinary master content revision.

	Changes here (permissions, profile assignment, group restriction mode,
	disabled/deleted authorized identities) may trigger an automatic refresh.
	Ordinary name/price contact edits are content-revision only.
	"""
	groups, empty = _group_sql_filter(group_filter)
	mode = group_filter.get("mode")
	group_sig = ",".join(sorted(groups or [])) if groups is not None else "*"
	# Identity-based disabled/deleted signals (not ordinary name edits).
	if empty:
		disabled_sig = "0|0|"
	else:
		params: dict[str, Any] = {}
		group_clause = ""
		if groups is not None:
			group_clause = "AND item_group in %(groups)s"
			params["groups"] = tuple(groups)
		row = frappe.db.sql(
			f"""
			SELECT
				COUNT(*) AS disabled_cnt,
				COALESCE(MAX(name), '') AS max_disabled_name,
				COALESCE(MAX(modified), '') AS max_disabled_mod
			FROM `tabItem`
			WHERE disabled = 1
				{group_clause}
			""",
			params,
		)[0]
		disabled_sig = "|".join(
			[cstr_safe(row[0]), cstr_safe(row[1]), cstr_safe(row[2])]
		)
	# Intentionally omit broad Item.max(modified) — ordinary name/price edits
	# belong to content_revision only and must not force automatic downloads.
	return build_revision_token(
		[
			"eligibility",
			CATALOG_SCHEMA_VERSION,
			pos_profile,
			mode,
			group_sig,
			_item_permission_sig(),
			profile_modified,
			disabled_sig,
		]
	)


def _offline_pricing_policy():
    """Conservative site-wide evidence for fixed-price offline sales."""
    import time

    active_rules = frappe.db.count(
        "Pricing Rule",
        filters={"disable": 0, "selling": 1},
    )

    special_prices = frappe.db.sql(
        """
        SELECT COUNT(*)
        FROM `tabItem Price`
        WHERE selling = 1
          AND IFNULL(customer, '') != ''
        """
    )[0][0]

    checked_at = int(time.time() * 1000)

    return {
        "version": 1,
        "active_selling_rules": int(active_rules),
        "customer_specific_prices": int(special_prices),
        "fixed_price_safe": (
            int(active_rules) == 0
            and int(special_prices) == 0
        ),
        "checked_at": checked_at,
        "expires_at": checked_at + 86400000,
    }


def compute_catalog_revision(*args, **kwargs):
    policy = _offline_pricing_policy()
    base = _compute_catalog_revision_base(*args, **kwargs)

    return build_revision_token([
        base,
        "offline-pricing-v1",
        policy["active_selling_rules"],
        policy["customer_specific_prices"],
        frappe.utils.today(),
    ])


def _compute_catalog_revision_base(
	*,
	pos_profile: str,
	price_list: str,
	group_filter: dict[str, Any],
	total_count: int,
	profile_modified: str,
) -> str:
	"""Deterministic content revision — Bin/stock intentionally omitted.

	Covers item/price/group/barcode/UOM/permissions/effective dates. Never
	swallows revision signal failures into an empty token.
	"""
	groups, empty_restricted = _group_sql_filter(group_filter)
	item_filters: list = [
		["disabled", "=", 0],
		["has_variants", "=", 0],
		["is_sales_item", "=", 1],
		["is_fixed_asset", "=", 0],
	]
	if empty_restricted:
		item_mod = ""
		barcode_mod, barcode_sig, barcode_count = "", "0", 0
		item_content = "0|0|"
	else:
		if groups is not None:
			item_filters.append(["item_group", "in", groups])
		item_mod = _max_modified("Item", item_filters)
		barcode_mod, barcode_sig, barcode_count = _barcode_revision_signals(groups, empty_restricted)
		item_content = _item_content_sig(groups, empty_restricted)

	price_mod = _max_modified(
		"Item Price",
		{"price_list": price_list, "selling": 1},
	)
	group_mod = _max_modified("Item Group")
	uom_mod = _max_modified("UOM Conversion Detail")
	mode = group_filter.get("mode")
	group_sig = ",".join(sorted(groups or [])) if groups is not None else "*"
	item_perm_sig = _item_permission_sig()
	price_effective = _price_effective_sig(price_list)

	return build_revision_token(
		[
			CATALOG_SCHEMA_VERSION,
			pos_profile,
			price_list,
			mode,
			group_sig,
			total_count,
			item_mod,
			item_content,
			price_mod,
			group_mod,
			uom_mod,
			barcode_count,
			barcode_mod,
			barcode_sig,
			item_perm_sig,
			price_effective,
			profile_modified,
		]
	)


# ---------------------------------------------------------------------------
# Data loaders (batched)
# ---------------------------------------------------------------------------


def _count_eligible_items(groups: list[str] | None, empty_restricted: bool) -> int:
	if empty_restricted:
		return 0
	permitted = _permitted_item_names()
	if permitted is not None and not permitted:
		return 0
	conditions = [
		"item.disabled = 0",
		"item.has_variants = 0",
		"item.is_sales_item = 1",
		"item.is_fixed_asset = 0",
	]
	params: dict[str, Any] = {}
	if groups is not None:
		conditions.append("item.item_group in %(groups)s")
		params["groups"] = tuple(groups)
	if permitted is not None:
		conditions.append("item.name in %(permitted_items)s")
		params["permitted_items"] = tuple(permitted)
	sql = f"SELECT COUNT(*) FROM `tabItem` item WHERE {' AND '.join(conditions)}"
	return cint(frappe.db.sql(sql, params)[0][0])


def _fetch_item_page(
	groups: list[str] | None, empty_restricted: bool, start: int, page_length: int
) -> list[dict[str, Any]]:
	if empty_restricted:
		return []
	permitted = _permitted_item_names()
	if permitted is not None and not permitted:
		return []
	conditions = [
		"item.disabled = 0",
		"item.has_variants = 0",
		"item.is_sales_item = 1",
		"item.is_fixed_asset = 0",
	]
	params: dict[str, Any] = {"start": start, "page_length": page_length}
	if groups is not None:
		conditions.append("item.item_group in %(groups)s")
		params["groups"] = tuple(groups)
	if permitted is not None:
		conditions.append("item.name in %(permitted_items)s")
		params["permitted_items"] = tuple(permitted)
	sql = f"""
		SELECT
			item.name AS item_code,
			item.item_name,
			item.item_group,
			item.description,
			item.image AS item_image,
			item.stock_uom,
			item.sales_uom,
			item.is_stock_item,
			item.has_serial_no,
			item.has_batch_no
		FROM `tabItem` item
		WHERE {" AND ".join(conditions)}
		ORDER BY item.name ASC
		LIMIT %(page_length)s OFFSET %(start)s
	"""
	return frappe.db.sql(sql, params, as_dict=True) or []


def _batch_item_prices(price_list: str, item_codes: list[str]) -> dict[str, list[dict[str, Any]]]:
	"""Generic authorized selling prices for the POS catalog price list only.

	Never includes customer-specific Item Prices (those require server pricing).
	Includes UOM, currency, validity and packing_unit so local pricing
	can refuse quantity-conditioned rates instead of treating them as generic.
	"""
	out: dict[str, list[dict[str, Any]]] = {code: [] for code in item_codes}
	if not item_codes:
		return out
	current_date = frappe.utils.today()
	rows = frappe.db.sql(
		"""
		SELECT
			item_code, uom, currency, price_list_rate, batch_no,
			valid_from, valid_upto,
			IFNULL(customer, '') AS customer,
			0 AS min_qty,
			IFNULL(packing_unit, 0) AS packing_unit
		FROM `tabItem Price`
		WHERE
			price_list = %(price_list)s
			AND selling = 1
			AND item_code in %(item_codes)s
			AND IFNULL(customer, '') = ''
			AND IFNULL(supplier, '') = ''
			AND (valid_from IS NULL OR valid_from <= %(today)s)
			AND (valid_upto IS NULL OR valid_upto >= %(today)s)
		ORDER BY item_code ASC, valid_from DESC
		""",
		{"price_list": price_list, "item_codes": tuple(item_codes), "today": current_date},
		as_dict=True,
	)
	for row in rows or []:
		# Defense in depth: never expose customer-specific rows as generic.
		if cstr_safe(row.get("customer")):
			continue
		out.setdefault(row.item_code, []).append(dict(row))
	return out


def _batch_uoms(item_codes: list[str]) -> dict[str, list[dict[str, Any]]]:
	out: dict[str, list[dict[str, Any]]] = {code: [] for code in item_codes}
	if not item_codes:
		return out
	rows = frappe.db.sql(
		"""
		SELECT parent AS item_code, uom, conversion_factor
		FROM `tabUOM Conversion Detail`
		WHERE parent in %(item_codes)s
		ORDER BY parent ASC, idx ASC
		""",
		{"item_codes": tuple(item_codes)},
		as_dict=True,
	)
	for row in rows or []:
		cf = row.conversion_factor
		out.setdefault(row.item_code, []).append(
			{
				"uom": row.uom,
				"conversion_factor": None if cf is None else flt(cf),
			}
		)
	return out


def _batch_barcodes(item_codes: list[str]) -> dict[str, list[dict[str, Any]]]:
	out: dict[str, list[dict[str, Any]]] = {code: [] for code in item_codes}
	if not item_codes:
		return out
	rows = frappe.db.sql(
		"""
		SELECT parent AS item_code, barcode, uom
		FROM `tabItem Barcode`
		WHERE parent in %(item_codes)s
		ORDER BY parent ASC, idx ASC
		""",
		{"item_codes": tuple(item_codes)},
		as_dict=True,
	)
	for row in rows or []:
		out.setdefault(row.item_code, []).append(
			{"barcode": cstr_safe(row.barcode), "uom": cstr_safe(row.uom)}
		)
	return out


def _batch_item_taxes(item_codes: list[str]) -> dict[str, list[dict[str, Any]]]:
	"""Static Item.taxes rows only — not a competing tax engine."""
	out: dict[str, list[dict[str, Any]]] = {code: [] for code in item_codes}
	if not item_codes:
		return out
	rows = frappe.db.sql(
		"""
		SELECT parent AS item_code, item_tax_template, IFNULL(tax_category, '') AS tax_category
		FROM `tabItem Tax`
		WHERE parent in %(item_codes)s
		ORDER BY parent ASC, idx ASC
		""",
		{"item_codes": tuple(item_codes)},
		as_dict=True,
	)
	for row in rows or []:
		out.setdefault(row.item_code, []).append(
			{
				"item_tax_template": cstr_safe(row.item_tax_template),
				"tax_category": cstr_safe(row.tax_category),
			}
		)
	return out


def _batch_stock_qty(warehouse: str, item_codes: list[str]) -> dict[str, float]:
	"""Available-for-sale qty (actual − reserved_stock − POS reserved), stock UOM."""
	out = {code: 0.0 for code in item_codes}
	if not warehouse or not item_codes:
		return out
	rows = frappe.db.sql(
		"""
		SELECT item_code, actual_qty, reserved_stock
		FROM `tabBin`
		WHERE warehouse = %(warehouse)s AND item_code in %(item_codes)s
		""",
		{"warehouse": warehouse, "item_codes": tuple(item_codes)},
		as_dict=True,
	)
	pos_reserved = {}
	try:
		from erpnext.accounts.doctype.pos_invoice.pos_invoice import get_pos_reserved_qty_map

		raw = get_pos_reserved_qty_map(set(item_codes), {warehouse})
		pos_reserved = {
			code: flt(raw.get((code, warehouse), 0.0)) for code in item_codes
		}
	except Exception:
		pos_reserved = {}
	for row in rows or []:
		out[row.item_code] = (
			flt(row.actual_qty) - flt(row.reserved_stock) - flt(pos_reserved.get(row.item_code))
		)
	return out


def _conversion_for(
	item_code: str, uom: str, uom_rows: list[dict[str, Any]], stock_uom: str
) -> tuple[float | None, bool]:
	"""Return (factor_or_None, missing). Never invents factor 1 for unknown UOMs."""
	if not uom or uom == stock_uom:
		return 1.0, False
	for row in uom_rows or []:
		if row.get("uom") == uom:
			cf = row.get("conversion_factor")
			if cf is None:
				return None, True
			return flt(cf), False
	try:
		cf = get_conversion_factor(item_code, uom).get("conversion_factor")
		if cf is None:
			return None, True
		return flt(cf), False
	except Exception:
		return None, True


def _assemble_items(
	items: list[dict[str, Any]],
	*,
	price_list: str,
	warehouse: str,
) -> tuple[list[dict[str, Any]], int]:
	codes = [r.item_code for r in items]
	prices = _batch_item_prices(price_list, codes)
	uoms = _batch_uoms(codes)
	barcodes = _batch_barcodes(codes)
	item_taxes = _batch_item_taxes(codes)
	stock = _batch_stock_qty(warehouse, codes)
	barcode_count = 0
	result = []

	for item in items:
		code = item.item_code
		uom_rows = list(uoms.get(code) or [])
		if item.stock_uom and not any(r.get("uom") == item.stock_uom for r in uom_rows):
			uom_rows = [{"uom": item.stock_uom, "conversion_factor": 1.0}, *uom_rows]

		sales_uom = item.sales_uom or item.stock_uom
		conv, missing = _conversion_for(code, sales_uom, uom_rows, item.stock_uom)
		priced = select_selling_uom_and_price(
			{
				"stock_uom": item.stock_uom,
				"sales_uom": item.sales_uom,
				"conversion_factor": conv,
				"conversion_missing": missing,
			},
			prices.get(code) or [],
		)
		selected_uom = priced.get("uom") or item.stock_uom
		selected_conv, selected_missing = _conversion_for(code, selected_uom, uom_rows, item.stock_uom)
		if selected_missing:
			priced["conversion_factor"] = None
			priced["conversion_missing"] = True
		else:
			priced["conversion_factor"] = selected_conv
			priced["conversion_missing"] = False

		actual_qty = flt(stock.get(code))
		if (
			item.stock_uom
			and selected_uom
			and item.stock_uom != selected_uom
			and selected_conv
			and not selected_missing
		):
			actual_qty = actual_qty // selected_conv

		item_barcodes = [b for b in (barcodes.get(code) or []) if b.get("barcode")]
		barcode_count += len(item_barcodes)
		primary_barcode = ""
		for b in item_barcodes:
			if not b.get("uom") or b.get("uom") == selected_uom:
				primary_barcode = b["barcode"]
				break
		if not primary_barcode and item_barcodes:
			primary_barcode = item_barcodes[0]["barcode"]

		# Ambiguous barcodes: same barcode mapped to multiple UOMs.
		barcode_uom_map: dict[str, set[str]] = {}
		for b in item_barcodes:
			barcode_uom_map.setdefault(b["barcode"], set()).add(b.get("uom") or "")
		ambiguous_barcodes = [bc for bc, uoms_set in barcode_uom_map.items() if len(uoms_set) > 1]

		price_list_rate = priced.get("price_list_rate")
		result.append(
			{
				"item_code": code,
				"item_name": item.item_name or code,
				"item_group": item.item_group or "",
				"description": item.description or "",
				"item_image": item.item_image,
				"stock_uom": item.stock_uom,
				"sales_uom": item.sales_uom or item.stock_uom,
				"is_stock_item": cint(item.is_stock_item),
				"has_serial_no": cint(item.has_serial_no),
				"has_batch_no": cint(item.has_batch_no),
				"uom": selected_uom,
				"conversion_factor": priced.get("conversion_factor"),
				"conversion_missing": bool(priced.get("conversion_missing")),
				"uoms": uom_rows,
				"item_prices": prices.get(code) or [],
				"price_list_rate": price_list_rate,
				# Explicit zero is a valid price; null/missing is not.
				"price_missing": price_list_rate is None,
				"currency": priced.get("currency"),
				"batch_no": priced.get("batch_no") or "",
				"barcode": primary_barcode,
				"barcodes": item_barcodes,
				"ambiguous_barcodes": ambiguous_barcodes,
				"item_taxes": item_taxes.get(code) or [],
				"actual_qty": actual_qty,
				"serial_no": "",
			}
		)

	return result, barcode_count


def validate_item_group_hierarchy(groups: list[dict[str, Any]]) -> None:
	"""Reject broken hierarchy metadata so clients never activate an invalid tree."""
	by_name = {cstr_safe(g.get("name")): g for g in (groups or []) if g.get("name")}
	for name, g in by_name.items():
		lft = cint(g.get("lft"))
		rgt = cint(g.get("rgt"))
		if rgt and lft and lft >= rgt:
			frappe.throw(_("Invalid Item Group hierarchy for {0} (lft/rgt).").format(name))
		parent = cstr_safe(g.get("parent_item_group"))
		if parent and parent not in by_name:
			# Ancestors must be present for nested expand; missing parent is invalid metadata.
			frappe.throw(
				_("Item Group hierarchy incomplete: missing parent {0} for {1}.").format(
					parent, name
				)
			)


def _load_item_groups(group_filter: dict[str, Any]) -> list[dict[str, Any]]:
	all_groups = frappe.get_all(
		"Item Group",
		fields=["name", "parent_item_group", "is_group", "lft", "rgt"],
		order_by="lft asc",
	)
	normalized = [
		{
			"name": g.name,
			"parent_item_group": g.parent_item_group or "",
			"is_group": cint(g.is_group),
			"lft": cint(g.lft),
			"rgt": cint(g.rgt),
		}
		for g in all_groups
	]
	if group_filter.get("mode") == "unrestricted":
		validate_item_group_hierarchy(normalized)
		return normalized
	permitted = set(group_filter.get("groups") or [])
	filtered = filter_ancestor_groups(normalized, permitted)
	validate_item_group_hierarchy(filtered)
	return filtered


def _cached_revision(
	*,
	pos_profile: str,
	price_list: str,
	group_filter: dict[str, Any],
	total_count: int,
	profile_modified: str,
) -> str:
	"""Request-local memo only — avoids recompute within one HTTP request.

	This is NOT cross-request caching; each page RPC still computes (or hits
	this same-request memo) independently.
	"""
	cache_key = (
		cstr_safe(getattr(frappe.local, "site", None)),
		cstr_safe(frappe.session.user),
		cstr_safe(pos_profile),
		cstr_safe(price_list),
		cstr_safe(total_count),
		cstr_safe(profile_modified),
		cstr_safe(group_filter.get("mode")),
		",".join(sorted(group_filter.get("groups") or []))
		if group_filter.get("groups") is not None
		else "*",
	)
	cached = getattr(frappe.local, "_nozom_catalog_revision_cache", None)
	if cached and cached.get("key") == cache_key:
		return cached["revision"]
	revision = compute_catalog_revision(
		pos_profile=pos_profile,
		price_list=price_list,
		group_filter=group_filter,
		total_count=total_count,
		profile_modified=profile_modified,
	)
	frappe.local._nozom_catalog_revision_cache = {"key": cache_key, "revision": revision}
	return revision


def _build_page_payload(
	*,
	profile: Any,
	scope: dict[str, str],
	price_list: str,
	start: int,
	page_length: int,
	include_groups: bool,
	expected_revision: str | None,
) -> dict[str, Any]:
	group_filter = resolve_item_group_filter(profile.name)
	groups, empty_restricted = _group_sql_filter(group_filter)
	total_count = _count_eligible_items(groups, empty_restricted)
	profile_modified = cstr_safe(getattr(profile, "modified", None))
	revision = _cached_revision(
		pos_profile=profile.name,
		price_list=price_list,
		group_filter=group_filter,
		total_count=total_count,
		profile_modified=profile_modified,
	)
	if expected_revision and cstr_safe(expected_revision) != revision:
		frappe.throw(
			_("Catalog revision changed during download. Please retry."),
			title=_("Catalog Revision Mismatch"),
		)

	items_raw = _fetch_item_page(groups, empty_restricted, start, page_length) if total_count else []
	items, barcode_count_page = _assemble_items(
		items_raw, price_list=price_list, warehouse=scope["warehouse"]
	)
	has_more = page_has_more(total_count, start, page_length, len(items))
	if cint(start) == 0 and cint(total_count) > 0 and len(items) == 0:
		frappe.throw(_("Catalog page 0 is empty while total_count is non-zero."))

	payload = {
		"schema_version": CATALOG_SCHEMA_VERSION,
		"catalog_revision": revision,
		"scope": scope,
		"scope_key": build_scope_key(**scope),
		"pos_profile": scope["pos_profile"],
		"company": scope["company"],
		"warehouse": scope["warehouse"],
		"price_list": scope["price_list"],
		"site": scope["site"],
		"user": scope["user"],
		"hide_unavailable_items": cint(profile.hide_unavailable_items),
		"item_group_mode": group_filter.get("mode"),
		"start": start,
		"page_length": page_length,
		"total_count": total_count,
		"page_count": len(items),
		"barcode_count_page": barcode_count_page,
		"has_more": has_more,
		"items": items,
		"item_groups": [],
		"fetched_at": str(now_datetime()),
	}
	# Page 0 must always carry hierarchy metadata — clients refuse incomplete activations.
	if include_groups or cint(start) == 0:
		payload["item_groups"] = _load_item_groups(group_filter)
		payload["group_count"] = len(payload["item_groups"])
	return payload


# ---------------------------------------------------------------------------
# Whitelisted API
# ---------------------------------------------------------------------------


@frappe.whitelist()
def get_catalog_manifest(pos_profile: str, price_list: str | None = None):
	"""Immutable-scope catalog manifest with content revision (stock excluded)."""
	profile = _load_profile(pos_profile)
	authorized_price_list = _resolve_authorized_price_list(profile, price_list)
	scope = _canonical_scope(profile, authorized_price_list)
	group_filter = resolve_item_group_filter(profile.name)
	groups, empty_restricted = _group_sql_filter(group_filter)
	total_count = _count_eligible_items(groups, empty_restricted)
	item_groups = _load_item_groups(group_filter)
	profile_modified = cstr_safe(getattr(profile, "modified", None))
	revision = compute_catalog_revision(
		pos_profile=profile.name,
		price_list=authorized_price_list,
		group_filter=group_filter,
		total_count=total_count,
		profile_modified=profile_modified,
	)
	eligibility_revision = compute_eligibility_revision(
		pos_profile=profile.name,
		group_filter=group_filter,
		profile_modified=profile_modified,
	)
	return {
		"schema_version": CATALOG_SCHEMA_VERSION,
		"catalog_revision": revision,
        "pricing_policy": _offline_pricing_policy(),
		"eligibility_revision": eligibility_revision,
		"scope": scope,
		"scope_key": build_scope_key(**scope),
		"total_count": total_count,
		"group_count": len(item_groups),
		"item_group_mode": group_filter.get("mode"),
		"hide_unavailable_items": cint(profile.hide_unavailable_items),
		"page_length_default": DEFAULT_PAGE_LENGTH,
		"fetched_at": str(now_datetime()),
	}


@frappe.whitelist()
def get_catalog_snapshot_page(
	pos_profile: str,
	price_list: str | None = None,
	start: int = 0,
	page_length: int = DEFAULT_PAGE_LENGTH,
	include_groups: int = 0,
	expected_revision: str | None = None,
):
	"""Return one deterministic page of the complete eligible catalog."""
	profile = _load_profile(pos_profile)
	authorized_price_list = _resolve_authorized_price_list(profile, price_list)
	scope = _canonical_scope(profile, authorized_price_list)
	return _build_page_payload(
		profile=profile,
		scope=scope,
		price_list=authorized_price_list,
		start=normalize_start(start),
		page_length=clamp_page_length(page_length),
		include_groups=bool(cint(include_groups)),
		expected_revision=expected_revision,
	)


@frappe.whitelist()
def get_catalog_item_groups(pos_profile: str):
	"""Complete permitted item-group hierarchy for a POS Profile."""
	profile = _load_profile(pos_profile)
	group_filter = resolve_item_group_filter(profile.name)
	groups = _load_item_groups(group_filter)
	return {
		"schema_version": CATALOG_SCHEMA_VERSION,
		"pos_profile": pos_profile,
		"item_group_mode": group_filter.get("mode"),
		"item_groups": groups,
		"group_count": len(groups),
	}

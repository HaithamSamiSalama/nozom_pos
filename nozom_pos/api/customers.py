# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""POS customers + addresses snapshot API — Stage 13 local-first masters.

Ordinary master content changes are intended for explicit sync hooks.
Eligibility/security changes are tracked separately.
Balances and credit limits are intentionally omitted.
"""

from __future__ import annotations

import hashlib
from typing import Any

import frappe
from frappe import _
from frappe.utils import cint, cstr

from erpnext.accounts.doctype.pos_profile.pos_profile import get_child_nodes

from nozom_pos.api.catalog import (
	build_revision_token,
	check_pos_profile_access,
	clamp_page_length,
	cstr_safe,
	encode_key_part,
	normalize_start,
	page_has_more,
	scopes_match,
)
from nozom_pos.print_utils import sanitize_location_url

CUSTOMERS_SCHEMA_VERSION = 1
DEFAULT_PAGE_LENGTH = 100
MAX_PAGE_LENGTH = 200
ADDRESS_BATCH_SIZE = 100


def build_customers_scope_key(
	*,
	site: str,
	user: str,
	company: str,
	pos_profile: str,
	group_sig: str,
) -> str:
	"""Collision-safe customers scope — must match JS customer_snapshot.scope_key."""
	return "!".join(
		[
			"v1c",
			encode_key_part(site),
			encode_key_part(user),
			encode_key_part(company),
			encode_key_part(pos_profile),
			encode_key_part(group_sig),
		]
	)


def _assert_profile_user_assignment(profile: Any) -> None:
	rows = profile.get("applicable_for_users") or []
	if not rows:
		return
	user = cstr_safe(frappe.session.user)
	if user == "Guest":
		frappe.throw(_("Not permitted."), frappe.PermissionError)
	if user == "Administrator":
		return
	allowed = {cstr_safe(r.user) for r in rows if cstr_safe(getattr(r, "user", None))}
	if user not in allowed:
		frappe.throw(
			_("User {0} is not assigned to POS Profile {1}.").format(user, profile.name),
			frappe.PermissionError,
		)


def _load_pos_profile(pos_profile: str) -> Any:
	check_pos_profile_access(pos_profile)
	profile = frappe.get_doc("POS Profile", pos_profile)
	_assert_profile_user_assignment(profile)
	return profile


def resolve_customer_group_filter(profile: Any) -> dict[str, Any]:
	"""Expand POS Profile customer groups including nested children."""
	rows = profile.get("customer_groups") or []
	if not rows:
		return {"mode": "unrestricted", "groups": None}

	expanded: set[str] = set()
	for row in rows:
		root = cstr_safe(getattr(row, "customer_group", None) or row.get("customer_group"))
		if not root:
			continue
		expanded.add(root)
		try:
			for node in get_child_nodes("Customer Group", root):
				if isinstance(node, dict):
					name = cstr_safe(node.get("name"))
				else:
					name = cstr_safe(getattr(node, "name", node))
				if name:
					expanded.add(name)
		except Exception:
			expanded.add(root)

	if not expanded:
		return {"mode": "restricted_empty", "groups": []}
	return {"mode": "restricted", "groups": sorted(expanded)}


def _permitted_names(doctype: str) -> set[str] | None:
	"""Installed Frappe get_permitted_documents returns [] when unrestricted.

	None → unrestricted (no User Permissions for this doctype).
	empty set → restricted-empty (explicit empty permit set; rare).
	non-empty set → restricted to those document names.
	"""
	from frappe.core.doctype.user_permission.user_permission import get_permitted_documents

	permitted = get_permitted_documents(doctype)
	# Actual installed API never returns None; empty list means unrestricted.
	if not permitted:
		return None
	names = {cstr_safe(n) for n in permitted if cstr_safe(n)}
	return names


def _permission_sig(doctype: str, prefix: str) -> str:
	"""Full effective permission signature — never truncate the permitted set."""
	permitted = _permitted_names(doctype)
	if permitted is None:
		return f"{prefix}:unrestricted"
	if not permitted:
		return f"{prefix}:restricted_empty"
	return build_revision_token(
		[prefix, "restricted", len(permitted), ",".join(sorted(permitted))]
	)


def _customer_permission_sig() -> str:
	return _permission_sig("Customer", "cust_perm")


def _address_permission_sig() -> str:
	return _permission_sig("Address", "addr_perm")


def _permitted_customer_names() -> set[str] | None:
	return _permitted_names("Customer")


def _permitted_address_names() -> set[str] | None:
	return _permitted_names("Address")


def _assert_master_read_permissions() -> None:
	frappe.has_permission("Customer", "read", throw=True)
	frappe.has_permission("Address", "read", throw=True)


def _filter_readable(doctype: str, names: list[str]) -> list[str]:
	"""Apply User Permission set + document-level has_permission."""
	if not names:
		return []
	permitted = _permitted_names(doctype)
	out: list[str] = []
	for name in names:
		n = cstr_safe(name)
		if not n:
			continue
		if permitted is not None and n not in permitted:
			continue
		if not frappe.has_permission(doctype, "read", doc=n):
			continue
		out.append(n)
	return out


def _group_sql_filter(group_filter: dict[str, Any]) -> tuple[list[str] | None, bool]:
	mode = group_filter.get("mode")
	if mode == "unrestricted":
		return None, False
	groups = group_filter.get("groups") or []
	if mode == "restricted_empty" or not groups:
		return [], True
	return list(groups), False


def _customer_filters(group_filter: dict[str, Any]) -> list:
	filters: list = [["disabled", "=", 0]]
	groups, empty = _group_sql_filter(group_filter)
	if empty:
		filters.append(["name", "=", "__nozom_no_match__"])
	elif groups is not None:
		filters.append(["customer_group", "in", groups])
	return filters


def _max_modified(doctype: str, filters: list | dict | None = None) -> str:
	try:
		rows = frappe.get_all(
			doctype,
			filters=filters or {},
			fields=["modified"],
			order_by="modified desc",
			limit_page_length=1,
			pluck="modified",
		)
		return cstr_safe(rows[0]) if rows else ""
	except Exception as exc:
		frappe.throw(
			_("Failed to compute customers revision signal: {0}").format(exc)
		)


def _customer_content_sig(group_filter: dict[str, Any]) -> str:
	groups, empty = _group_sql_filter(group_filter)
	if empty:
		return "0|0|"
	params: dict[str, Any] = {}
	group_clause = ""
	if groups is not None:
		group_clause = "AND customer_group in %(groups)s"
		params["groups"] = tuple(groups)
	row = frappe.db.sql(
		f"""
		SELECT
			COUNT(*) AS cnt,
			COALESCE(SUM(CRC32(CONCAT(
				name, '|', IFNULL(customer_name, ''), '|', IFNULL(customer_group, ''), '|',
				IFNULL(mobile_no, ''), '|', IFNULL(tax_id, ''), '|', IFNULL(disabled, 0)
			))), 0) AS content_sig,
			COALESCE(MAX(name), '') AS max_name
		FROM `tabCustomer`
		WHERE disabled = 0
			{group_clause}
		""",
		params,
	)[0]
	return "|".join([cstr_safe(row[0]), cstr_safe(row[1]), cstr_safe(row[2])])


def _disabled_customer_identity_sig(group_filter: dict[str, Any]) -> str:
	"""Identity signal for disabled customers — not ordinary name/contact edits."""
	groups, empty = _group_sql_filter(group_filter)
	if empty:
		return "0|0|"
	params: dict[str, Any] = {}
	group_clause = ""
	if groups is not None:
		group_clause = "AND customer_group in %(groups)s"
		params["groups"] = tuple(groups)
	row = frappe.db.sql(
		f"""
		SELECT
			COUNT(*) AS disabled_cnt,
			COALESCE(MAX(name), '') AS max_disabled_name,
			COALESCE(MAX(modified), '') AS max_disabled_mod
		FROM `tabCustomer`
		WHERE disabled = 1
			{group_clause}
		""",
		params,
	)[0]
	return "|".join([cstr_safe(row[0]), cstr_safe(row[1]), cstr_safe(row[2])])


def _disabled_address_identity_sig() -> str:
	row = frappe.db.sql(
		"""
		SELECT
			COUNT(*) AS disabled_cnt,
			COALESCE(MAX(name), '') AS max_disabled_name,
			COALESCE(MAX(modified), '') AS max_disabled_mod
		FROM `tabAddress`
		WHERE IFNULL(disabled, 0) = 1
		"""
	)[0]
	return "|".join([cstr_safe(row[0]), cstr_safe(row[1]), cstr_safe(row[2])])


def _customer_link_identity_sig() -> str:
	"""Dynamic Link identity changes (count + bounds) without broad Address.max(modified)."""
	row = frappe.db.sql(
		"""
		SELECT
			COUNT(*) AS cnt,
			COALESCE(MAX(name), '') AS max_name,
			COALESCE(MAX(modified), '') AS max_mod
		FROM `tabDynamic Link`
		WHERE link_doctype = 'Customer' AND parenttype = 'Address'
		"""
	)[0]
	return "|".join([cstr_safe(row[0]), cstr_safe(row[1]), cstr_safe(row[2])])


def compute_customers_eligibility_revision(
	*,
	pos_profile: str,
	group_filter: dict[str, Any],
	profile_modified: str,
) -> str:
	groups, _empty = _group_sql_filter(group_filter)
	mode = group_filter.get("mode")
	group_sig = ",".join(sorted(groups or [])) if groups is not None else "*"
	# Permission + disabled/link identity signals only. Ordinary customer name /
	# contact edits must not force automatic full downloads (content_revision).
	return build_revision_token(
		[
			"cust_eligibility",
			CUSTOMERS_SCHEMA_VERSION,
			pos_profile,
			mode,
			group_sig,
			_customer_permission_sig(),
			_address_permission_sig(),
			profile_modified,
			_disabled_customer_identity_sig(group_filter),
			_disabled_address_identity_sig(),
			_customer_link_identity_sig(),
		]
	)


def compute_customers_content_revision(
	*,
	pos_profile: str,
	group_filter: dict[str, Any],
	customer_count: int,
	address_count: int,
	profile_modified: str,
) -> str:
	groups, empty = _group_sql_filter(group_filter)
	mode = group_filter.get("mode")
	group_sig = ",".join(sorted(groups or [])) if groups is not None else "*"
	if empty:
		cust_mod = ""
		content = "0|0|"
	else:
		filters = _customer_filters(group_filter)
		cust_mod = _max_modified("Customer", filters)
		content = _customer_content_sig(group_filter)

	addr_mod = _max_modified("Address", {"disabled": 0})
	link_mod = _max_modified("Dynamic Link", {"link_doctype": "Customer", "parenttype": "Address"})

	return build_revision_token(
		[
			"cust_content",
			CUSTOMERS_SCHEMA_VERSION,
			pos_profile,
			mode,
			group_sig,
			customer_count,
			address_count,
			cust_mod,
			content,
			addr_mod,
			link_mod,
			_customer_permission_sig(),
			profile_modified,
		]
	)


def _current_scope(profile: Any, group_filter: dict[str, Any]) -> dict[str, Any]:
	groups, _empty = _group_sql_filter(group_filter)
	group_sig = ",".join(sorted(groups or [])) if groups is not None else "*"
	site = cstr_safe(getattr(frappe.local, "site", None) or frappe.utils.get_url())
	scope = {
		"site": site,
		"user": cstr_safe(frappe.session.user),
		"company": cstr_safe(profile.company),
		"pos_profile": cstr_safe(profile.name),
		"group_sig": group_sig,
	}
	scope["scope_key"] = build_customers_scope_key(**scope)
	return scope


def _list_eligible_address_pairs(customer_names: list[str]) -> list[tuple[str, str]]:
	"""Canonical authorized (address, customer) pairs for count AND pagination.

	- Shared addresses appear once per linked eligible customer.
	- Disabled / missing / unauthorized Address docs are excluded before paging.
	- Same dataset is reused for manifest counts and snapshot pages.
	"""
	if not customer_names:
		return []

	raw_pairs: list[tuple[str, str]] = []
	for i in range(0, len(customer_names), 500):
		chunk = customer_names[i : i + 500]
		links = frappe.get_all(
			"Dynamic Link",
			filters={
				"link_doctype": "Customer",
				"link_name": ["in", chunk],
				"parenttype": "Address",
			},
			fields=["parent", "link_name"],
		)
		for link in links:
			parent = cstr_safe(link.parent)
			cust = cstr_safe(link.link_name)
			if parent and cust:
				raw_pairs.append((parent, cust))

	if not raw_pairs:
		return []

	addr_names = list({p[0] for p in raw_pairs})
	# Enabled addresses only — exclude before pagination.
	enabled: set[str] = set()
	for i in range(0, len(addr_names), 500):
		chunk = addr_names[i : i + 500]
		# get_list enforces role permissions; _filter_readable adds user-perm + doc checks.
		listed = frappe.get_list(
			"Address",
			filters={"name": ["in", chunk], "disabled": 0},
			pluck="name",
			limit_page_length=len(chunk),
		)
		enabled.update(_filter_readable("Address", listed))

	seen: set[tuple[str, str]] = set()
	pairs: list[tuple[str, str]] = []
	for addr_name, cust in sorted(raw_pairs, key=lambda p: (p[0], p[1])):
		if addr_name not in enabled:
			continue
		key = (addr_name, cust)
		if key in seen:
			continue
		seen.add(key)
		pairs.append(key)
	return pairs


def _list_eligible_customer_names(group_filter: dict[str, Any]) -> list[str]:
	groups, empty = _group_sql_filter(group_filter)
	if empty:
		return []
	filters = _customer_filters(group_filter)
	permitted = _permitted_customer_names()
	# restricted-empty User Permission set → no customers
	if permitted is not None and not permitted:
		return []

	names: list[str] = []
	start = 0
	page = 500
	while True:
		batch = frappe.get_list(
			"Customer",
			filters=filters,
			pluck="name",
			order_by="modified desc, name asc",
			limit_start=start,
			limit_page_length=page,
		)
		if not batch:
			break
		raw_len = len(batch)
		if permitted is not None:
			batch = [n for n in batch if n in permitted]
		# Document-level read permission (role + share + user perm).
		names.extend(_filter_readable("Customer", batch))
		if raw_len < page:
			break
		start += page
		if start > 1000000:
			break
	return names


CUSTOMER_FIELDS = [
	"name",
	"customer_name",
	"customer_type",
	"customer_group",
	"territory",
	"mobile_no",
	"email_id",
	"tax_id",
	"image",
	"customer_primary_address",
	"primary_address",
	"default_price_list",
	"disabled",
	"modified",
]


def _serialize_customer(row: dict[str, Any]) -> dict[str, Any]:
	return {
		"name": row.get("name"),
		"customer": row.get("name"),
		"customer_name": row.get("customer_name") or row.get("name"),
		"customer_type": row.get("customer_type") or "Individual",
		"customer_group": row.get("customer_group") or "",
		"territory": row.get("territory") or "",
		"mobile_no": row.get("mobile_no") or "",
		"telephone": row.get("mobile_no") or "",
		"email_id": row.get("email_id") or "",
		"tax_id": row.get("tax_id") or "",
		"image": row.get("image") or "",
		"customer_primary_address": row.get("customer_primary_address") or "",
		"primary_address": row.get("primary_address") or "",
		"default_price_list": row.get("default_price_list") or "",
		"disabled": cint(row.get("disabled")),
		"modified": cstr_safe(row.get("modified")),
	}


def _address_fields() -> list[str]:
	fields = [
		"name",
		"address_title",
		"address_type",
		"address_line1",
		"address_line2",
		"city",
		"state",
		"country",
		"pincode",
		"phone",
		"email_id",
		"is_primary_address",
		"is_shipping_address",
		"disabled",
		"modified",
	]
	if frappe.db.has_column("Address", "nozom_delivery_location_link"):
		fields.append("nozom_delivery_location_link")
	if frappe.db.has_column("Address", "nozom_mobile_no"):
		fields.append("nozom_mobile_no")
	if frappe.db.has_column("Address", "nozom_recipient_name"):
		fields.append("nozom_recipient_name")
	return fields


def _serialize_address(row: dict[str, Any], customer: str) -> dict[str, Any]:
	display_parts = [
		row.get("address_line1"),
		row.get("address_line2"),
		row.get("city"),
		row.get("state"),
		row.get("pincode"),
		row.get("country"),
	]
	return {
		"name": row.get("name"),
		"server_address_name": row.get("name"),
		"customer": customer,
		"server_customer_name": customer,
		"address_title": row.get("address_title") or _("Address"),
		"address_type": row.get("address_type") or "",
		"address_line1": row.get("address_line1") or "",
		"address_line2": row.get("address_line2") or "",
		"city": row.get("city") or "",
		"state": row.get("state") or "",
		"country": row.get("country") or "",
		"pincode": row.get("pincode") or "",
		"phone": row.get("phone") or "",
		"email_id": row.get("email_id") or "",
		"mobile_no": row.get("nozom_mobile_no") or row.get("phone") or "",
		"recipient_name": row.get("nozom_recipient_name") or "",
		"nozom_delivery_location_link": sanitize_location_url(
			row.get("nozom_delivery_location_link")
		),
		"is_primary_address": cint(row.get("is_primary_address")),
		"is_shipping_address": cint(row.get("is_shipping_address")),
		"disabled": cint(row.get("disabled")),
		"modified": cstr_safe(row.get("modified")),
		"server_modified": cstr_safe(row.get("modified")),
		"display": ", ".join([cstr_safe(p) for p in display_parts if cstr_safe(p)]),
	}


def _request_cache() -> dict[str, Any]:
	if not hasattr(frappe.local, "nozom_customers_snapshot_cache"):
		frappe.local.nozom_customers_snapshot_cache = {}
	return frappe.local.nozom_customers_snapshot_cache


def _prepare_context(pos_profile: str) -> dict[str, Any]:
	cache = _request_cache()
	key = cstr_safe(pos_profile)
	if key in cache:
		return cache[key]

	_assert_master_read_permissions()
	profile = _load_pos_profile(pos_profile)
	group_filter = resolve_customer_group_filter(profile)
	scope = _current_scope(profile, group_filter)
	customer_names = _list_eligible_customer_names(group_filter)
	customer_count = len(customer_names)
	# One canonical pair dataset for count + pagination (shared addresses kept).
	address_pairs = _list_eligible_address_pairs(customer_names)
	address_count = len(address_pairs)
	profile_modified = cstr_safe(getattr(profile, "modified", None))
	content_revision = compute_customers_content_revision(
		pos_profile=profile.name,
		group_filter=group_filter,
		customer_count=customer_count,
		address_count=address_count,
		profile_modified=profile_modified,
	)
	eligibility_revision = compute_customers_eligibility_revision(
		pos_profile=profile.name,
		group_filter=group_filter,
		profile_modified=profile_modified,
	)
	ctx = {
		"profile": profile,
		"group_filter": group_filter,
		"scope": scope,
		"customer_names": customer_names,
		"customer_count": customer_count,
		"address_pairs": address_pairs,
		"address_count": address_count,
		"content_revision": content_revision,
		"eligibility_revision": eligibility_revision,
	}
	cache[key] = ctx
	return ctx


@frappe.whitelist()
def get_customers_manifest(pos_profile: str) -> dict[str, Any]:
	"""Light auth/validity manifest for customers+addresses masters."""
	ctx = _prepare_context(pos_profile)
	return {
		"schema_version": CUSTOMERS_SCHEMA_VERSION,
		"catalog_revision": ctx["content_revision"],
		"content_revision": ctx["content_revision"],
		"eligibility_revision": ctx["eligibility_revision"],
		"scope": ctx["scope"],
		"scope_key": ctx["scope"]["scope_key"],
		"customer_count": ctx["customer_count"],
		"address_count": ctx["address_count"],
		"total_count": ctx["customer_count"],
		"item_group_mode": ctx["group_filter"].get("mode"),
		"customer_group_mode": ctx["group_filter"].get("mode"),
		# Canonical expanded group identity for offline scope persistence.
		"group_sig": ctx["scope"].get("group_sig"),
		"customer_groups": list(ctx["group_filter"].get("groups") or [])
		if ctx["group_filter"].get("mode") != "unrestricted"
		else None,
	}


@frappe.whitelist()
def get_customers_snapshot_page(
	pos_profile: str,
	start: int | None = 0,
	page_length: int | None = None,
	expected_revision: str | None = None,
) -> dict[str, Any]:
	"""Paginated eligible customers — no artificial MAX_CUSTOMERS limit."""
	ctx = _prepare_context(pos_profile)
	if expected_revision and cstr_safe(expected_revision) != cstr_safe(ctx["content_revision"]):
		frappe.throw(_("Customers revision changed during download"), frappe.ValidationError)

	start_i = normalize_start(start)
	page_len = clamp_page_length(page_length)
	names = ctx["customer_names"][start_i : start_i + page_len]
	rows = []
	if names:
		# get_list enforces permissions; never assume get_all does.
		fetched = frappe.get_list(
			"Customer",
			filters={"name": ["in", names], "disabled": 0},
			fields=CUSTOMER_FIELDS,
			limit_page_length=len(names),
		)
		readable = set(_filter_readable("Customer", [r.name for r in fetched]))
		by_name = {r.name: r for r in fetched if r.name in readable}
		# Preserve deterministic pagination order from names list.
		for name in names:
			row = by_name.get(name)
			if row:
				rows.append(_serialize_customer(row))

	return {
		"schema_version": CUSTOMERS_SCHEMA_VERSION,
		"catalog_revision": ctx["content_revision"],
		"content_revision": ctx["content_revision"],
		"eligibility_revision": ctx["eligibility_revision"],
		"scope": ctx["scope"],
		"scope_key": ctx["scope"]["scope_key"],
		"start": start_i,
		"page_length": page_len,
		"total_count": ctx["customer_count"],
		"page_count": len(rows),
		"has_more": page_has_more(ctx["customer_count"], start_i, page_len, len(rows)),
		"customers": rows,
		"items": rows,
	}


@frappe.whitelist()
def get_addresses_snapshot_page(
	pos_profile: str,
	start: int | None = 0,
	page_length: int | None = None,
	expected_revision: str | None = None,
) -> dict[str, Any]:
	"""Paginated addresses linked only to eligible customers (batched, not per-customer)."""
	ctx = _prepare_context(pos_profile)
	if expected_revision and cstr_safe(expected_revision) != cstr_safe(ctx["content_revision"]):
		frappe.throw(_("Customers revision changed during download"), frappe.ValidationError)

	start_i = normalize_start(start)
	page_len = clamp_page_length(page_length)
	# Same canonical pair dataset used for counting — disabled/unauthorized
	# already excluded; shared addresses retained as separate customer pairs.
	pairs = ctx.get("address_pairs") or []
	total = len(pairs)
	if not pairs:
		return {
			"schema_version": CUSTOMERS_SCHEMA_VERSION,
			"catalog_revision": ctx["content_revision"],
			"content_revision": ctx["content_revision"],
			"eligibility_revision": ctx["eligibility_revision"],
			"scope": ctx["scope"],
			"scope_key": ctx["scope"]["scope_key"],
			"start": start_i,
			"page_length": page_len,
			"total_count": 0,
			"page_count": 0,
			"has_more": False,
			"addresses": [],
			"items": [],
		}

	page_pairs = pairs[start_i : start_i + page_len]
	addr_names = list({p[0] for p in page_pairs})
	rows_out = []
	if addr_names:
		fetched = frappe.get_list(
			"Address",
			filters={"name": ["in", addr_names], "disabled": 0},
			fields=_address_fields(),
			limit_page_length=len(addr_names),
		)
		readable = set(_filter_readable("Address", [r.name for r in fetched]))
		by_name = {r.name: r for r in fetched if r.name in readable}
		for addr_name, customer in page_pairs:
			row = by_name.get(addr_name)
			if not row:
				# Should not happen when pairs were built from the same filter;
				# skip rather than resurrect unauthorized/disabled rows.
				continue
			rows_out.append(_serialize_address(row, customer))

	return {
		"schema_version": CUSTOMERS_SCHEMA_VERSION,
		"catalog_revision": ctx["content_revision"],
		"content_revision": ctx["content_revision"],
		"eligibility_revision": ctx["eligibility_revision"],
		"scope": ctx["scope"],
		"scope_key": ctx["scope"]["scope_key"],
		"start": start_i,
		"page_length": page_len,
		"total_count": total,
		"page_count": len(rows_out),
		"has_more": page_has_more(total, start_i, page_len, len(rows_out)),
		"addresses": rows_out,
		"items": rows_out,
	}


@frappe.whitelist()
def get_addresses_for_customers(customers):
	"""Batch-load addresses — no hard first-80 / first-120 customer cap for POS masters.

	Still chunks server-side to keep IN clauses bounded.
	"""
	if isinstance(customers, str):
		customers = frappe.parse_json(customers)
	if not isinstance(customers, list):
		return {}

	_assert_master_read_permissions()
	out: dict[str, list] = {}
	names = _filter_readable("Customer", [cstr_safe(c) for c in customers if cstr_safe(c)])

	for i in range(0, len(names), ADDRESS_BATCH_SIZE):
		chunk = names[i : i + ADDRESS_BATCH_SIZE]
		links = frappe.get_all(
			"Dynamic Link",
			filters={
				"link_doctype": "Customer",
				"link_name": ["in", chunk],
				"parenttype": "Address",
			},
			fields=["parent", "link_name"],
		)
		by_customer: dict[str, list[str]] = {}
		for link in links:
			by_customer.setdefault(cstr_safe(link.link_name), []).append(cstr_safe(link.parent))

		all_addr = list({a for addrs in by_customer.values() for a in addrs})
		fetched = {}
		if all_addr:
			rows = frappe.get_list(
				"Address",
				filters={"name": ["in", all_addr], "disabled": 0},
				fields=_address_fields(),
				order_by="is_shipping_address desc, is_primary_address desc, modified desc",
				limit_page_length=len(all_addr),
			)
			readable = set(_filter_readable("Address", [r.name for r in rows]))
			fetched = {r.name: r for r in rows if r.name in readable}

		for customer in chunk:
			addr_names = by_customer.get(customer) or []
			out[customer] = [
				_serialize_address(fetched[n], customer) for n in addr_names if n in fetched
			]

	return out

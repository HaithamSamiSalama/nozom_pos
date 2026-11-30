# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Physical UNIQUE index readiness for nozom_idempotency_key.

Custom Field unique=1 does NOT guarantee a physical MariaDB UNIQUE index.
Financial sync must fail closed until single-column UNIQUE indexes exist on:

  - `tabPOS Invoice`.`nozom_idempotency_key`
  - `tabSales Invoice`.`nozom_idempotency_key`

Migration code is prepared here and in patches/. Do NOT run CREATE INDEX
from sync endpoints. Operators run migrate / apply_unique_indexes explicitly.
"""

from __future__ import annotations

from typing import Any

import frappe
from frappe import _

IDEMPOTENCY_FIELD = "nozom_idempotency_key"
TARGET_DOCTYPES = ("POS Invoice", "Sales Invoice")
INDEX_NAME = "nozom_idempotency_key"


def _table_name(doctype: str) -> str:
	return f"tab{doctype}"


def inspect_column_null_empty(doctype: str) -> dict[str, Any]:
	"""Count NULL vs empty-string vs non-empty values (read-only)."""
	table = _table_name(doctype)
	if not frappe.db.has_column(doctype, IDEMPOTENCY_FIELD):
		return {
			"doctype": doctype,
			"column_exists": False,
			"null_count": 0,
			"empty_count": 0,
			"non_empty_count": 0,
		}
	row = frappe.db.sql(
		f"""
		SELECT
			SUM(CASE WHEN `{IDEMPOTENCY_FIELD}` IS NULL THEN 1 ELSE 0 END) AS null_count,
			SUM(CASE WHEN `{IDEMPOTENCY_FIELD}` IS NOT NULL
				AND TRIM(`{IDEMPOTENCY_FIELD}`) = '' THEN 1 ELSE 0 END) AS empty_count,
			SUM(CASE WHEN `{IDEMPOTENCY_FIELD}` IS NOT NULL
				AND TRIM(`{IDEMPOTENCY_FIELD}`) <> '' THEN 1 ELSE 0 END) AS non_empty_count
		FROM `{table}`
		""",
		as_dict=True,
	)[0]
	return {
		"doctype": doctype,
		"column_exists": True,
		"null_count": int(row.get("null_count") or 0),
		"empty_count": int(row.get("empty_count") or 0),
		"non_empty_count": int(row.get("non_empty_count") or 0),
	}


def find_duplicate_keys(doctype: str) -> list[dict[str, Any]]:
	"""Non-empty duplicate idempotency keys within one doctype. Preserves documents."""
	if not frappe.db.has_column(doctype, IDEMPOTENCY_FIELD):
		return []
	table = _table_name(doctype)
	rows = frappe.db.sql(
		f"""
		SELECT `{IDEMPOTENCY_FIELD}` AS idempotency_key, COUNT(*) AS cnt,
			GROUP_CONCAT(name ORDER BY creation SEPARATOR ',') AS names
		FROM `{table}`
		WHERE `{IDEMPOTENCY_FIELD}` IS NOT NULL
			AND TRIM(`{IDEMPOTENCY_FIELD}`) <> ''
		GROUP BY `{IDEMPOTENCY_FIELD}`
		HAVING COUNT(*) > 1
		""",
		as_dict=True,
	)
	return [
		{
			"doctype": doctype,
			"idempotency_key": r.idempotency_key,
			"count": int(r.cnt),
			"names": [n for n in str(r.names or "").split(",") if n],
		}
		for r in rows
	]


def find_cross_doctype_collisions() -> list[dict[str, Any]]:
	"""Same non-empty key present on both POS Invoice and Sales Invoice."""
	if not all(frappe.db.has_column(dt, IDEMPOTENCY_FIELD) for dt in TARGET_DOCTYPES):
		return []
	rows = frappe.db.sql(
		f"""
		SELECT p.`{IDEMPOTENCY_FIELD}` AS idempotency_key,
			p.name AS pos_name, s.name AS si_name
		FROM `tabPOS Invoice` p
		INNER JOIN `tabSales Invoice` s
			ON s.`{IDEMPOTENCY_FIELD}` = p.`{IDEMPOTENCY_FIELD}`
		WHERE p.`{IDEMPOTENCY_FIELD}` IS NOT NULL
			AND TRIM(p.`{IDEMPOTENCY_FIELD}`) <> ''
		""",
		as_dict=True,
	)
	return [
		{
			"idempotency_key": r.idempotency_key,
			"pos_invoice": r.pos_name,
			"sales_invoice": r.si_name,
		}
		for r in rows
	]


def physical_unique_index_info(doctype: str) -> dict[str, Any]:
	"""Inspect MariaDB SHOW INDEX / information_schema for a single-column UNIQUE."""
	table = _table_name(doctype)
	db_name = None
	try:
		db_name = frappe.conf.get("db_name")
	except Exception:
		db_name = None
	if not db_name and hasattr(frappe.db, "get_database_name"):
		try:
			db_name = frappe.db.get_database_name()
		except Exception:
			db_name = None

	if db_name:
		rows = frappe.db.sql(
			"""
			SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SEQ_IN_INDEX, NULLABLE
			FROM information_schema.STATISTICS
			WHERE TABLE_SCHEMA = %s
				AND TABLE_NAME = %s
				AND COLUMN_NAME = %s
			ORDER BY INDEX_NAME, SEQ_IN_INDEX
			""",
			(db_name, table, IDEMPOTENCY_FIELD),
			as_dict=True,
		)
	else:
		rows = frappe.db.sql(
			"""
			SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SEQ_IN_INDEX, NULLABLE
			FROM information_schema.STATISTICS
			WHERE TABLE_NAME = %s
				AND COLUMN_NAME = %s
				AND TABLE_SCHEMA = DATABASE()
			ORDER BY INDEX_NAME, SEQ_IN_INDEX
			""",
			(table, IDEMPOTENCY_FIELD),
			as_dict=True,
		)

	# Prefer an index whose sole column is the idempotency key and NON_UNIQUE=0.
	by_index: dict[str, list[dict[str, Any]]] = {}
	for r in rows or []:
		by_index.setdefault(r.INDEX_NAME, []).append(r)

	unique_single = None
	for name, cols in by_index.items():
		if len(cols) == 1 and int(cols[0].NON_UNIQUE) == 0:
			unique_single = {
				"index_name": name,
				"non_unique": 0,
				"nullable": cols[0].get("NULLABLE"),
			}
			break

	return {
		"doctype": doctype,
		"table": table,
		"column": IDEMPOTENCY_FIELD,
		"indexes": [
			{
				"index_name": name,
				"non_unique": int(cols[0].NON_UNIQUE),
				"columns": [c.COLUMN_NAME for c in cols],
				"nullable": cols[0].get("NULLABLE"),
			}
			for name, cols in by_index.items()
		],
		"has_physical_unique": unique_single is not None,
		"unique_index": unique_single,
	}


def preflight_report() -> dict[str, Any]:
	"""Full preflight: duplicates, null/empty distribution, cross-doctype, index status.

	Never deletes, renames, normalizes, or rewrites existing invoice identities.
	"""
	per_doctype = {}
	blocking: list[dict[str, Any]] = []
	for dt in TARGET_DOCTYPES:
		value_stats = inspect_column_null_empty(dt)
		dups = find_duplicate_keys(dt)
		index_info = physical_unique_index_info(dt)
		per_doctype[dt] = {
			"values": value_stats,
			"duplicates": dups,
			"index": index_info,
		}
		if dups:
			blocking.append(
				{
					"code": "DUPLICATE_IDEMPOTENCY_KEYS",
					"doctype": dt,
					"duplicates": dups,
					"message": _(
						"Duplicate non-empty nozom_idempotency_key values exist on {0}. "
						"Manual intervention required before creating a UNIQUE index."
					).format(dt),
				}
			)
		if not value_stats.get("column_exists"):
			blocking.append(
				{
					"code": "COLUMN_MISSING",
					"doctype": dt,
					"message": _("Column {0} missing on {1}.").format(IDEMPOTENCY_FIELD, dt),
				}
			)

	cross = find_cross_doctype_collisions()
	if cross:
		blocking.append(
			{
				"code": "CROSS_DOCTYPE_COLLISION",
				"collisions": cross,
				"message": _(
					"Identical nozom_idempotency_key values exist on both POS Invoice "
					"and Sales Invoice. Manual intervention required."
				),
			}
		)

	ready = (
		not blocking
		and all(per_doctype[dt]["index"]["has_physical_unique"] for dt in TARGET_DOCTYPES)
		and all(per_doctype[dt]["values"]["column_exists"] for dt in TARGET_DOCTYPES)
	)
	return {
		"ready": ready,
		"blocking": blocking,
		"per_doctype": per_doctype,
		"cross_doctype_collisions": cross,
		"can_create_indexes": not blocking
		and all(per_doctype[dt]["values"]["column_exists"] for dt in TARGET_DOCTYPES)
		and not all(per_doctype[dt]["index"]["has_physical_unique"] for dt in TARGET_DOCTYPES),
	}


def assert_unique_indexes_ready() -> dict[str, Any]:
	"""Fail closed when physical UNIQUE indexes are not ready for financial sync."""
	report = preflight_report()
	if report.get("ready"):
		return report

	# Prefer index-missing as the primary sync gate when duplicates aren't the issue.
	missing = [
		dt
		for dt in TARGET_DOCTYPES
		if not report["per_doctype"][dt]["index"]["has_physical_unique"]
	]
	if report.get("blocking"):
		codes = [b.get("code") for b in report["blocking"]]
		frappe.throw(
			_(
				"Offline financial sync is blocked: idempotency index preflight failed ({0}). "
				"Run nozom_pos.offline_idempotency_indexes.preflight_report and resolve "
				"duplicates before applying UNIQUE indexes."
			).format(", ".join(codes)),
			frappe.ValidationError,
			title=_("Schema Not Ready"),
		)
	if missing:
		frappe.throw(
			_(
				"Offline financial sync requires physical UNIQUE indexes on "
				"nozom_idempotency_key for {0}. Custom Field unique=1 is not sufficient. "
				"Apply the prepared migration (nozom_pos.patches.ensure_idempotency_unique_indexes) "
				"after preflight passes."
			).format(", ".join(missing)),
			frappe.ValidationError,
			title=_("Schema Not Ready"),
		)
	frappe.throw(
		_("Offline financial sync schema readiness check failed."),
		frappe.ValidationError,
		title=_("Schema Not Ready"),
	)
	return report  # unreachable


def create_unique_index_sql(doctype: str) -> str:
	"""DDL statement for a single-column UNIQUE index (not executed here)."""
	table = _table_name(doctype)
	# MariaDB allows multiple NULLs under UNIQUE; empty strings collide.
	return (
		f"ALTER TABLE `{table}` "
		f"ADD UNIQUE INDEX `{INDEX_NAME}` (`{IDEMPOTENCY_FIELD}`)"
	)


def apply_unique_indexes(*, dry_run: bool = True) -> dict[str, Any]:
	"""Idempotent UNIQUE index creation.

	Default dry_run=True prepares the plan without executing DDL.
	Stage 28 must not execute migration — call with dry_run=False only via
	explicit migrate/patch after operator approval.
	"""
	report = preflight_report()
	plan = []
	for dt in TARGET_DOCTYPES:
		info = report["per_doctype"][dt]["index"]
		if info["has_physical_unique"]:
			plan.append({"doctype": dt, "action": "skip_exists", "sql": None})
			continue
		if not report["per_doctype"][dt]["values"]["column_exists"]:
			plan.append({"doctype": dt, "action": "blocked_column_missing", "sql": None})
			continue
		plan.append(
			{
				"doctype": dt,
				"action": "create",
				"sql": create_unique_index_sql(dt),
			}
		)

	if report.get("blocking"):
		return {
			"ok": False,
			"dry_run": dry_run,
			"executed": False,
			"blocking": report["blocking"],
			"plan": plan,
			"message": _("Preflight blocked UNIQUE index creation."),
		}

	executed = []
	if dry_run:
		return {
			"ok": True,
			"dry_run": True,
			"executed": False,
			"plan": plan,
			"message": _("Dry run only — no DDL executed."),
		}

	for step in plan:
		if step["action"] != "create" or not step["sql"]:
			executed.append({**step, "result": "skipped"})
			continue
		frappe.db.sql(step["sql"])
		executed.append({**step, "result": "created"})

	frappe.clear_cache()
	return {
		"ok": True,
		"dry_run": False,
		"executed": True,
		"plan": executed,
		"message": _("UNIQUE indexes applied."),
	}

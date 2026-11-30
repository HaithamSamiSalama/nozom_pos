# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Prepare / apply physical UNIQUE indexes on nozom_idempotency_key.

This patch is registered for operator-driven migrate. Stage 28 prepares the
code only — do not run bench migrate as part of Stage 28 verification.

Behavior:
  1. Preflight duplicates / NULL / empty / cross-doctype collisions.
  2. Fail safely (raise) when intervention is required — never rewrite invoices.
  3. Create missing single-column UNIQUE indexes when preflight is clean.
"""

from __future__ import annotations


def execute():
	from nozom_pos.offline_idempotency_indexes import apply_unique_indexes

	result = apply_unique_indexes(dry_run=False)
	if not result.get("ok"):
		# Fail migrate loudly — operator must resolve duplicates manually.
		import frappe

		frappe.throw(result.get("message") or "Idempotency UNIQUE index preflight failed.")

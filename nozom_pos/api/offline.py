import time
import random

import frappe
from frappe import _
from frappe.utils import cint, cstr, flt, get_datetime, nowdate, nowtime
from nozom_pos.api.offline_finance import (
	ALLOWED_DOCTYPES as FINANCE_ALLOWED_DOCTYPES,
	acquire_idempotency_lock,
	apply_authorized_taxes,
	classify_db_error,
	extract_actual_snapshot,
	extract_expected_snapshot,
	financial_mismatch_result,
	is_commit_uncertain_error,
	is_retryable_db_error,
	legacy_tax_evidence_sufficient,
	posting_datetime_from_payload,
	reconcile_snapshots,
	release_idempotency_lock,
	resolve_payment_accounts,
	validate_payment_accounts,
)
from nozom_pos.offline_idempotency_indexes import assert_unique_indexes_ready


ALLOWED_DOCTYPES = FINANCE_ALLOWED_DOCTYPES
MAX_BATCH_SIZE = 25
LOCAL_CUSTOMER_PREFIX = "LOC-CUST-"
MAX_DB_RETRIES = 4


def cstr_safe(value):
	if value is None:
		return ""
	return str(value).strip()


def _payment_row_dict(pay, company):
	"""Build a Sales Invoice Payment row from already-authorized payment dict.

	Account/type must already be resolved via resolve_payment_accounts.
	Does not swallow mapping errors or invent accounts.
	"""
	mop = (pay.get("mode_of_payment") or "").strip()
	amount = flt(pay.get("amount"))
	account = (pay.get("account") or "").strip()
	row = {
		"mode_of_payment": mop,
		"amount": amount,
	}
	if account:
		row["account"] = account
	# Type comes from authoritative server Mode of Payment data only.
	if pay.get("type"):
		row["type"] = pay.get("type")
	return row


def _authorize_offline_sync_context(payload):
	"""Server-side authorization independent of client controller / cached session probes."""
	user = frappe.session.user
	if not user or user == "Guest":
		frappe.throw(_("Authentication required."), frappe.AuthenticationError)

	company = cstr_safe(payload.get("company"))
	pos_profile = cstr_safe(payload.get("pos_profile"))
	customer = cstr_safe(payload.get("customer"))
	doctype = _resolve_doctype(payload)
	opening_id = cstr_safe(
		payload.get("nozom_pos_opening_entry")
		or payload.get("pos_opening_entry")
		or payload.get("pos_opening")
	)
	cashier = cstr_safe(payload.get("user") or payload.get("cashier") or user)

	if not company or not pos_profile:
		frappe.throw(_("Company and POS Profile are required."), frappe.ValidationError)
	if not opening_id:
		frappe.throw(
			_("Original POS Opening Entry is required for offline sync."),
			frappe.ValidationError,
		)
	if doctype not in ALLOWED_DOCTYPES:
		frappe.throw(_("Unsupported invoice type: {0}").format(doctype))

	# POS Profile access / entitlement — select-or-read against named profile.
	if not frappe.has_permission("POS Profile", "read", doc=pos_profile):
		frappe.throw(
			_("Not permitted to use POS Profile {0}.").format(pos_profile),
			frappe.PermissionError,
		)
	profile_company = frappe.db.get_value("POS Profile", pos_profile, "company")
	if cstr_safe(profile_company) != company:
		frappe.throw(
			_("POS Profile {0} does not belong to company {1}.").format(pos_profile, company)
		)

	# Original cashier opening identity.
	from nozom_pos.api.period_opening_link import validate_opening

	validate_opening(opening_id, cashier, pos_profile, company)

	# Warehouse from profile / payload must belong to company when present.
	warehouse = cstr_safe(payload.get("set_warehouse") or payload.get("warehouse"))
	if not warehouse:
		warehouse = cstr_safe(frappe.db.get_value("POS Profile", pos_profile, "warehouse"))
	if warehouse:
		wh_company = frappe.db.get_value("Warehouse", warehouse, "company")
		if wh_company and cstr_safe(wh_company) != company:
			frappe.throw(
				_("Warehouse {0} does not belong to company {1}.").format(warehouse, company)
			)

	# Customer access.
	if customer and not customer.startswith(LOCAL_CUSTOMER_PREFIX):
		if not frappe.db.exists("Customer", customer):
			frappe.throw(_("Customer {0} not found.").format(customer))
		if not frappe.has_permission("Customer", "read", doc=customer):
			frappe.throw(
				_("Not permitted to use customer {0}.").format(customer),
				frappe.PermissionError,
			)

	frappe.has_permission(doctype, "create", throw=True)
	frappe.has_permission(doctype, "submit", throw=True)

	return {
		"user": user,
		"cashier": cashier,
		"company": company,
		"pos_profile": pos_profile,
		"opening_id": opening_id,
		"doctype": doctype,
		"warehouse": warehouse,
		"customer": customer,
	}


def _parse_payload(payload):
	if isinstance(payload, str):
		payload = frappe.parse_json(payload)
	if not isinstance(payload, dict):
		frappe.throw(_("Invalid offline transaction payload."))
	return payload


def _parse_payload_list(payloads):
	if isinstance(payloads, str):
		payloads = frappe.parse_json(payloads)
	if not isinstance(payloads, list):
		frappe.throw(_("Invalid offline batch payload."))
	return payloads


def _find_by_idempotency_key(key):
	"""Locate invoice by idempotency key across allowed doctypes.

	Does not assume uniqueness from metadata alone — checks both doctypes and
	returns a collision marker when more than one match exists.
	"""
	if not key:
		return None
	hits = []
	for doctype in ALLOWED_DOCTYPES:
		if not frappe.db.has_column(doctype, "nozom_idempotency_key"):
			continue
		names = frappe.get_all(
			doctype,
			filters={"nozom_idempotency_key": key},
			pluck="name",
			limit_page_length=5,
		)
		for name in names or []:
			hits.append({"doctype": doctype, "name": name})
	if not hits:
		return None
	if len(hits) > 1:
		return {"collision": True, "hits": hits}
	return hits[0]


def _reconcile_existing_invoice(existing, payload, key, local_id):
	"""Classify an existing idempotent invoice — never auto-SYNC without finance check."""
	if existing.get("collision"):
		return {
			"status": "CONFLICT",
			"error_code": "IDEMPOTENCY_COLLISION",
			"idempotency_key": key,
			"local_uuid": local_id,
			"message": _("Multiple invoices share this idempotency key."),
			"hits": existing.get("hits"),
		}

	doctype = existing["doctype"]
	name = existing["name"]
	if not frappe.has_permission(doctype, "read", doc=name):
		return {
			"status": "CONFLICT",
			"error_code": "PERMISSION_DENIED",
			"idempotency_key": key,
			"local_uuid": local_id,
			"doctype": doctype,
			"name": name,
			"message": _("Not permitted to access the existing invoice."),
		}

	doc = frappe.get_doc(doctype, name)
	docstatus = cint(doc.docstatus)
	if docstatus == 0:
		return {
			"status": "CONFLICT",
			"error_code": "EXISTING_DRAFT",
			"idempotency_key": key,
			"local_uuid": local_id,
			"doctype": doctype,
			"name": name,
			"message": _("An unsubmitted draft already exists for this offline sale."),
		}
	if docstatus == 2:
		return {
			"status": "CONFLICT",
			"error_code": "EXISTING_CANCELLED",
			"idempotency_key": key,
			"local_uuid": local_id,
			"doctype": doctype,
			"name": name,
			"message": _("A cancelled invoice exists for this offline sale."),
		}

	expected = extract_expected_snapshot(payload)
	actual = extract_actual_snapshot(doc)
	reconciliation = reconcile_snapshots(
		expected, actual, doc=doc, require_submitted=True
	)
	if not reconciliation["ok"]:
		return financial_mismatch_result(
			key, local_id, reconciliation, doctype=doctype, name=name
		)

	return {
		"status": "SYNCED",
		"already_existed": True,
		"doctype": doctype,
		"name": name,
		"idempotency_key": key,
		"local_uuid": local_id,
		"local_receipt_no": payload.get("local_receipt_no"),
		"paid_amount": flt(doc.paid_amount),
		"outstanding_amount": flt(doc.outstanding_amount),
		"grand_total": flt(doc.rounded_total) or flt(doc.grand_total),
		"financially_reconciled": True,
	}


def _find_customer_by_idempotency(key):
	if not key:
		return None
	# Prefer custom field if present; fall back to naming series match via remarks/meta store
	if frappe.db.has_column("Customer", "nozom_customer_idempotency_key"):
		name = frappe.db.get_value("Customer", {"nozom_customer_idempotency_key": key}, "name")
		if name:
			return name
	return None


def _validate_offline_payload(payload):
	key = (payload.get("idempotency_key") or "").strip()
	if not key:
		frappe.throw(_("Idempotency key is required."))

	if not payload.get("pos_profile"):
		frappe.throw(_("POS Profile is required."))
	if not payload.get("company"):
		frappe.throw(_("Company is required."))
	if not payload.get("customer"):
		frappe.throw(_("Customer is required."))

	customer = cstr_safe(payload.get("customer"))
	if customer.startswith(LOCAL_CUSTOMER_PREFIX):
		frappe.throw(
			_("Local customer {0} must be synced before the invoice.").format(customer),
			title=_("Offline Sync Conflict"),
		)

	items = payload.get("items") or []
	if not items:
		frappe.throw(_("At least one item is required."))

	for row in items:
		serial_no = cstr_safe(row.get("serial_no"))
		batch_no = cstr_safe(row.get("batch_no"))
		if serial_no in ("null", "undefined", "None"):
			serial_no = ""
		if batch_no in ("null", "undefined", "None"):
			batch_no = ""
		if serial_no or batch_no:
			frappe.throw(
				_("Serial/Batch items cannot be synced from offline queue in this phase."),
				title=_("Offline Sync Conflict"),
			)
		if flt(row.get("qty")) <= 0:
			frappe.throw(_("Item quantity must be greater than zero."))
		if not row.get("item_code"):
			frappe.throw(_("Item code is required."))

	# Positive payment rows only. Empty list = unpaid/credit sale (allowed when profile permits).
	payments = [p for p in (payload.get("payments") or []) if flt(p.get("amount")) > 0]

	paid = flt(payload.get("paid_amount"))
	if payments:
		paid = sum(flt(p.get("amount")) for p in payments)

	total = flt(payload.get("rounded_total")) or flt(payload.get("grand_total"))
	allow_partial = cint(
		frappe.db.get_value("POS Profile", payload.get("pos_profile"), "allow_partial_payment")
	)

	if total > 0 and paid + 0.0001 < total and not allow_partial:
		frappe.throw(
			_("Partial Payment in POS Transactions are not allowed."),
			title=_("Offline Sync Conflict"),
		)

	return key, items, payments


def _resolve_doctype(payload):
	doctype = payload.get("invoice_doctype")
	if doctype in ALLOWED_DOCTYPES:
		return doctype
	return frappe.db.get_single_value("POS Settings", "invoice_type") or "POS Invoice"


def _apply_item_row(doc, row):
	return doc.append(
		"items",
		{
			"item_code": row.get("item_code"),
			"qty": flt(row.get("qty")),
			"uom": row.get("uom"),
			"rate": flt(row.get("rate")),
			"price_list_rate": flt(row.get("price_list_rate") or row.get("rate")),
			"discount_percentage": flt(row.get("discount_percentage")),
			"discount_amount": flt(row.get("discount_amount")),
			"warehouse": row.get("warehouse") or doc.set_warehouse,
			"notes": row.get("notes") or "",
			"use_serial_batch_fields": 1,
		},
	)


def _conflict_or_failed(key, error_text, local_id=None):
	lower = (error_text or "").lower()
	validation_tokens = (
		"validationerror",
		"validation error",
		"at least one mode of payment",
		"mandatory",
		"permissionerror",
		"not permitted",
		"insufficient permission",
		"cannot be",
		"is required",
		# Permanent phone / contact validation — stop endless customer retries.
		"invalidphonenumber",
		"invalid phone",
		"not a valid phone",
		"valid phone number",
		"رقم هاتف",
		"هاتف صالح",
	)
	conflict_tokens = (
		"stock",
		"insufficient",
		"not available",
		"serial",
		"batch",
		"opening entry",
		"disabled",
		"credit limit",
		"offline sync conflict",
		"partial payment",
		"tax id",
		"already exists",
		"duplicate",
	)
	if any(token in lower for token in validation_tokens):
		return {
			"status": "CONFLICT",
			"idempotency_key": key,
			"local_uuid": local_id,
			"error_code": "VALIDATION_FAILED",
			"message": error_text,
		}
	status = "CONFLICT" if any(token in lower for token in conflict_tokens) else "FAILED"
	return {
		"status": status,
		"idempotency_key": key,
		"local_uuid": local_id,
		"error_code": "BUSINESS_CONFLICT" if status == "CONFLICT" else "SYNC_FAILED",
		"message": error_text,
	}


def _seed_zero_payment_modes(doc):
	"""Deprecated: unpaid/credit sales must not invent Cash=0 rows.

	Kept as a no-op so older call sites remain safe. validate_mode_of_payment /
	validate_pos_paid_amount now allow empty payments when paid_amount is 0.
	"""
	return


def _create_and_submit(payload, key, items, payments):
	doctype = _resolve_doctype(payload)
	if doctype not in ALLOWED_DOCTYPES:
		frappe.throw(_("Unsupported invoice type: {0}").format(doctype))

	frappe.has_permission(doctype, "create", throw=True)
	frappe.has_permission(doctype, "submit", throw=True)

	doc = frappe.new_doc(doctype)
	doc.is_pos = 1
	if doctype == "Sales Invoice":
		doc.is_created_using_pos = 1

	doc.company = payload.get("company")
	doc.pos_profile = payload.get("pos_profile")
	doc.customer = payload.get("customer")
	doc.selling_price_list = payload.get("selling_price_list")
	doc.currency = payload.get("currency")
	doc.conversion_rate = flt(payload.get("conversion_rate") or 1)
	doc.order_notes = payload.get("order_notes") or ""
	doc.remarks = payload.get("remarks") or _("Synced from NOZOM POS offline queue ({0})").format(
		payload.get("local_receipt_no") or key
	)
	if payload.get("nozom_order_number"):
		doc.nozom_order_number = payload.get("nozom_order_number")
	doc.nozom_idempotency_key = key
	# Original offline opening identity, never resolve using the sync-time opening.
	from nozom_pos.api.period_opening_link import validate_opening
	opening_id = (payload.get("nozom_pos_opening_entry") or payload.get("pos_opening_entry")
	              or payload.get("pos_opening"))
	if opening_id:
		validate_opening(opening_id, frappe.session.user, doc.pos_profile, doc.company)
		if not frappe.db.has_column(doctype, "nozom_pos_opening_entry"):
			frappe.throw(
				_("POS opening linkage is not installed."),
				frappe.ValidationError,
			)
		doc.nozom_pos_opening_entry = opening_id
	doc.ignore_pricing_rule = 1

	# Historical delivery snapshots (do not live-link updates later)
	from nozom_pos.print_utils import sanitize_location_url

	phone_snap = cstr_safe(
		payload.get("nozom_customer_phone_snapshot") or payload.get("contact_mobile")
	)
	billing_display = cstr_safe(payload.get("address_display"))
	shipping_display = cstr_safe(payload.get("shipping_address"))
	title_snap = cstr_safe(payload.get("nozom_address_title_snapshot"))
	recipient_snap = cstr_safe(payload.get("nozom_recipient_name_snapshot"))
	location_snap = sanitize_location_url(payload.get("nozom_delivery_location_link_snapshot"))
	# Distinct billing vs shipping — never assign the same name to both by default.
	billing_name = cstr_safe(payload.get("customer_address"))
	shipping_name = cstr_safe(payload.get("shipping_address_name"))
	if billing_name.startswith("LOC-ADDR-"):
		billing_name = ""
	if shipping_name.startswith("LOC-ADDR-"):
		shipping_name = ""

	if phone_snap:
		doc.contact_mobile = phone_snap
		if hasattr(doc, "nozom_customer_phone_snapshot"):
			doc.nozom_customer_phone_snapshot = phone_snap
	if billing_display:
		doc.address_display = billing_display
	if shipping_display:
		doc.shipping_address = shipping_display
	elif billing_display and not shipping_name:
		# Shipping display absent and no distinct shipping name — leave shipping empty
		# rather than forcing billing into shipping.
		pass
	if title_snap and hasattr(doc, "nozom_address_title_snapshot"):
		doc.nozom_address_title_snapshot = title_snap
	if recipient_snap and hasattr(doc, "nozom_recipient_name_snapshot"):
		doc.nozom_recipient_name_snapshot = recipient_snap
	if location_snap and hasattr(doc, "nozom_delivery_location_link_snapshot"):
		doc.nozom_delivery_location_link_snapshot = location_snap
	fulfillment = cstr_safe(payload.get("nozom_fulfillment_method"))
	if fulfillment and hasattr(doc, "nozom_fulfillment_method"):
		doc.nozom_fulfillment_method = fulfillment
	# Address: distinguish explicit empty historical snapshot from missing legacy fields.
	address_explicitly_empty = cint(payload.get("address_explicitly_empty"))
	if address_explicitly_empty:
		# Do not attach current default customer addresses to historical invoices.
		doc.customer_address = ""
		doc.shipping_address_name = ""
		doc.address_display = billing_display or ""
		doc.shipping_address = shipping_display or ""
	else:
		if billing_name:
			doc.customer_address = billing_name
		if shipping_name:
			doc.shipping_address_name = shipping_name
		# Never collapse distinct addresses into one name when only one was provided.

	posted = posting_datetime_from_payload(payload.get("created_at"))
	if posted:
		doc.set_posting_time = 1
		doc.posting_date = posted[0]
		doc.posting_time = posted[1]
	else:
		# Invalid/missing historical timestamp must NOT silently become current time.
		# Require created_at for offline historical fidelity.
		if payload.get("created_at"):
			frappe.throw(
				_("Invalid offline sale timestamp; cannot determine posting date/time."),
				frappe.ValidationError,
			)
		frappe.throw(
			_("Offline sale created_at is required for historical posting."),
			frappe.ValidationError,
		)

	# Resolve payment accounts onto a working copy — never mutate immutable payload payments.
	authorized_payments = resolve_payment_accounts(doc, payments)

	doc.set("payments", [])
	for pay in authorized_payments:
		doc.append("payments", _payment_row_dict(pay, doc.company))
	# Unpaid/credit: leave payments empty — do not invent Cash=0 rows.

	doc.set("items", [])
	for row in items:
		_apply_item_row(doc, row)

	if (
		payload.get("additional_discount_percentage") is not None
		and payload.get("additional_discount_percentage") != ""
	):
		doc.additional_discount_percentage = flt(payload.get("additional_discount_percentage"))
	elif payload.get("discount_amount") is not None and payload.get("discount_amount") != "":
		doc.discount_amount = flt(payload.get("discount_amount"))

	# Authoritative tax reconstruction BEFORE set_missing_values.
	# Root cause of ACC-PSINV-2026-00143: for_validate=True never copied
	# profile.taxes_and_charges, so taxes stayed empty and paid>grand made change.
	if not legacy_tax_evidence_sufficient(payload):
		frappe.throw(
			_("Insufficient tax evidence to reconstruct this offline sale safely."),
			frappe.ValidationError,
		)
	apply_authorized_taxes(doc, payload)

	doc.set_missing_values(for_validate=True)

	# Ensure taxes remain after set_missing_values (re-apply if stripped).
	if not doc.get("taxes") and doc.taxes_and_charges:
		doc.set_taxes()

	# Historical empty address must survive set_missing_values customer defaults.
	if address_explicitly_empty:
		doc.customer_address = ""
		doc.shipping_address_name = ""
		doc.address_display = billing_display or ""
		doc.shipping_address = shipping_display or ""
	else:
		# Re-assert distinct billing/shipping after defaults.
		if billing_name:
			doc.customer_address = billing_name
		if shipping_name:
			doc.shipping_address_name = shipping_name
		elif billing_name and cstr_safe(doc.shipping_address_name) == billing_name:
			# Do not leave shipping pointing at billing when shipping was absent.
			doc.shipping_address_name = ""

	for idx, row in enumerate(items):
		if idx >= len(doc.items):
			break
		target = doc.items[idx]
		target.rate = flt(row.get("rate"))
		if row.get("notes"):
			target.notes = row.get("notes")
		# Preserve explicit zero discounts — never use truthiness.
		if row.get("discount_percentage") is not None and row.get("discount_percentage") != "":
			target.discount_percentage = flt(row.get("discount_percentage"))
		elif row.get("discount_amount") is not None and row.get("discount_amount") != "":
			target.discount_amount = flt(row.get("discount_amount"))

	# Re-apply authorized payments after set_missing_values (which may touch payment table).
	if authorized_payments:
		doc.set("payments", [])
		for pay in authorized_payments:
			doc.append("payments", _payment_row_dict(pay, doc.company))
		# Preserve offline paid/change intent — do not invent change from tax loss.
		doc.paid_amount = sum(flt(p.get("amount")) for p in authorized_payments)
		# Explicit zero change must survive; missing stays 0 without inventing.
		if payload.get("change_amount") is not None and payload.get("change_amount") != "":
			doc.change_amount = flt(payload.get("change_amount"))
		else:
			doc.change_amount = 0
	else:
		# Ensure unpaid stays unpaid — strip any profile-seeded zero mop rows.
		doc.set("payments", [])
		doc.paid_amount = 0
		doc.base_paid_amount = 0
		doc.change_amount = 0

	# Native calculation lifecycle — never force grand_total/VAT from client.
	doc.calculate_taxes_and_totals()

	# POS outstanding is normally finalized in before_submit.
	# Calculate it through the existing POS controller before
	# comparing the authoritative pre-submit financial snapshot.
	if doc.doctype == "POS Invoice":
		doc.set_outstanding_amount()

	expected = extract_expected_snapshot(payload)
	pre = reconcile_snapshots(expected, extract_actual_snapshot(doc), doc=doc)
	if not pre["ok"]:
		frappe.local.nozom_offline_last_mismatch = pre
		frappe.throw(
			_("Offline sale financial totals do not match before submit."),
			frappe.ValidationError,
		)

	doc.flags.ignore_permissions = False
	doc.flags.nozom_offline_sync = True
	doc.insert()
	doc.submit()

	# Post-submit reconciliation before caller commits.
	doc.reload()
	post = reconcile_snapshots(
		expected, extract_actual_snapshot(doc), doc=doc, require_submitted=True
	)
	if not post["ok"]:
		# Roll back this sale — do not leave a mismatched submitted invoice.
		frappe.db.rollback()
		frappe.local.nozom_offline_last_mismatch = post
		frappe.throw(
			_("Offline sale financial totals do not match after submit."),
			frappe.ValidationError,
		)
	return doc


def _safe_full_rollback():
	"""Full rollback. On failure, abort immediately — never continue creating invoices."""
	try:
		frappe.db.rollback()
		return None
	except Exception as rb_err:
		return rb_err


def _refresh_transaction_snapshot():
	"""End the current RR snapshot so the next read sees committed peers."""
	err = _safe_full_rollback()
	if err is not None:
		return err
	return None


def _sync_one_payload(payload):
	"""Sync one offline sale with independent transaction boundary + idempotency lock."""
	local_id = payload.get("local_uuid") or payload.get("id")
	try:
		_authorize_offline_sync_context(payload)
		key, items, payments = _validate_offline_payload(payload)
	except Exception as e:
		return {
			"status": "FAILED",
			"idempotency_key": (payload.get("idempotency_key") or "").strip() or None,
			"local_uuid": local_id,
			"error_code": "VALIDATION_FAILED",
			"message": str(e),
		}

	# Acquire idempotency lock BEFORE authoritative lookup.
	if not acquire_idempotency_lock(key):
		return {
			"status": "FAILED",
			"idempotency_key": key,
			"local_uuid": local_id,
			"error_code": "LOCK_TIMEOUT",
			"message": _("Could not acquire sync lock for this sale. Retry shortly."),
		}

	try:
		# Fresh snapshot after lock under REPEATABLE-READ.
		rb_err = _refresh_transaction_snapshot()
		if rb_err is not None:
			return {
				"status": "FAILED",
				"idempotency_key": key,
				"local_uuid": local_id,
				"error_code": "ROLLBACK_FAILED",
				"uncertain_identity": True,
				"message": _("Could not refresh database snapshot after lock: {0}").format(rb_err),
			}
		return _sync_one_payload_locked(payload, key, items, payments, local_id)
	finally:
		# Hold lock through commit; always release.
		release_idempotency_lock(key)


def _sync_one_payload_locked(payload, key, items, payments, local_id):
	existing = _find_by_idempotency_key(key)
	if existing:
		return _reconcile_existing_invoice(existing, payload, key, local_id)

	last_error = None
	for attempt in range(MAX_DB_RETRIES):
		try:
			# Clear any prior mismatch marker.
			if hasattr(frappe.local, "nozom_offline_last_mismatch"):
				delattr(frappe.local, "nozom_offline_last_mismatch")

			doc = _create_and_submit(payload, key, items, payments)
			# Acknowledge only after durable commit of this sale's boundary.
			try:
				frappe.db.commit()
			except Exception as commit_err:
				# Commit uncertainty — reconcile by identity; never blind-retry create.
				klass = classify_db_error(commit_err)
				rb_err = _safe_full_rollback()
				if rb_err is not None:
					return {
						"status": "FAILED",
						"idempotency_key": key,
						"local_uuid": local_id,
						"error_code": "ROLLBACK_FAILED",
						"uncertain_identity": True,
						"message": _(
							"Commit failed and rollback also failed; identity uncertain: {0}"
						).format(rb_err),
					}
				# Fresh snapshot then identity reconciliation.
				existing = _find_by_idempotency_key(key)
				if existing:
					return _reconcile_existing_invoice(existing, payload, key, local_id)
				return {
					"status": "FAILED",
					"idempotency_key": key,
					"local_uuid": local_id,
					"error_code": "COMMIT_UNCERTAIN",
					"uncertain_identity": True,
					"db_error_class": klass,
					"message": _(
						"Commit outcome uncertain and no invoice found for reconciliation: {0}"
					).format(commit_err),
				}
			return {
				"status": "SYNCED",
				"already_existed": False,
				"doctype": doc.doctype,
				"name": doc.name,
				"idempotency_key": key,
				"local_uuid": local_id,
				"local_receipt_no": payload.get("local_receipt_no"),
				"paid_amount": flt(doc.paid_amount),
				"outstanding_amount": flt(doc.outstanding_amount),
				"grand_total": flt(doc.rounded_total) or flt(doc.grand_total),
				"financially_reconciled": True,
			}
		except frappe.DuplicateEntryError as e:
			rb_err = _safe_full_rollback()
			if rb_err is not None:
				return {
					"status": "FAILED",
					"idempotency_key": key,
					"local_uuid": local_id,
					"error_code": "ROLLBACK_FAILED",
					"uncertain_identity": True,
					"message": _("Duplicate detected but rollback failed: {0}").format(rb_err),
				}
			existing = _find_by_idempotency_key(key)
			if existing:
				return _reconcile_existing_invoice(existing, payload, key, local_id)
			return _conflict_or_failed(key, _("Duplicate entry while syncing."), local_id)
		except Exception as e:
			last_error = e
			rb_err = _safe_full_rollback()
			if rb_err is not None:
				# Abort immediately — never continue creating invoices.
				return {
					"status": "FAILED",
					"idempotency_key": key,
					"local_uuid": local_id,
					"error_code": "ROLLBACK_FAILED",
					"uncertain_identity": True,
					"message": _(
						"Database rollback failed after sync error; aborting: {0}"
					).format(rb_err),
				}

			mismatch = getattr(frappe.local, "nozom_offline_last_mismatch", None)
			if mismatch or "financial totals do not match" in str(e).lower():
				recon = mismatch or {
					"ok": False,
					"diffs": [],
					"expected": extract_expected_snapshot(payload),
					"actual": None,
				}
				return financial_mismatch_result(key, local_id, recon)

			klass = classify_db_error(e)
			if klass == "commit_uncertain" or is_commit_uncertain_error(e):
				existing = _find_by_idempotency_key(key)
				if existing:
					return _reconcile_existing_invoice(existing, payload, key, local_id)
				return {
					"status": "FAILED",
					"idempotency_key": key,
					"local_uuid": local_id,
					"error_code": "COMMIT_UNCERTAIN",
					"uncertain_identity": True,
					"message": str(e),
				}

			if klass == "duplicate":
				existing = _find_by_idempotency_key(key)
				if existing:
					return _reconcile_existing_invoice(existing, payload, key, local_id)

			if is_retryable_db_error(e) and attempt < MAX_DB_RETRIES - 1:
				# Refresh snapshot before retry, then reconcile.
				snap_err = _refresh_transaction_snapshot()
				if snap_err is not None:
					return {
						"status": "FAILED",
						"idempotency_key": key,
						"local_uuid": local_id,
						"error_code": "ROLLBACK_FAILED",
						"uncertain_identity": True,
						"message": _("Could not refresh snapshot before retry: {0}").format(
							snap_err
						),
					}
				existing = _find_by_idempotency_key(key)
				if existing:
					return _reconcile_existing_invoice(existing, payload, key, local_id)
				delay = (0.05 * (2 ** attempt)) + random.uniform(0, 0.05)
				time.sleep(delay)
				continue

			if isinstance(e, frappe.ValidationError) or getattr(e, "__class__", type).__name__ in (
				"ValidationError",
				"MandatoryError",
				"PermissionError",
				"LinkValidationError",
				"AuthenticationError",
			):
				return {
					"status": "CONFLICT",
					"idempotency_key": key,
					"local_uuid": local_id,
					"error_code": "VALIDATION_FAILED",
					"message": str(e),
				}
			result = _conflict_or_failed(key, str(e), local_id)
			if result["status"] == "FAILED":
				frappe.log_error(frappe.get_traceback(), "NOZOM POS Offline Sync")
			return result

	return _conflict_or_failed(key, str(last_error or _("Sync failed after retries.")), local_id)


def _find_existing_customer_conflict(payload):
	"""Detect TRN / mobile collisions without overwriting server data."""
	tax_id = cstr_safe(payload.get("tax_id"))
	mobile = cstr_safe(payload.get("mobile_no"))
	conflicts = []

	if tax_id and frappe.db.has_column("Customer", "tax_id"):
		existing = frappe.db.get_value("Customer", {"tax_id": tax_id}, ["name", "customer_name"], as_dict=True)
		if existing:
			conflicts.append(
				_("Tax ID / TRN {0} already belongs to customer {1} ({2}).").format(
					tax_id, existing.name, existing.customer_name
				)
			)

	if mobile and frappe.db.has_column("Customer", "mobile_no"):
		# Soft signal only when tax_id did not already conflict on a different customer
		pass

	return conflicts


def _cstr(value):
	return (value or "").strip() if isinstance(value, str) else str(value or "").strip()


def _default_address_country(payload=None):
	country = _cstr((payload or {}).get("country"))
	if country:
		return country
	company = _cstr((payload or {}).get("company"))
	if company and frappe.db.exists("Company", company):
		return frappe.db.get_value("Company", company, "country") or "United Arab Emirates"
	return frappe.db.get_single_value("System Settings", "country") or "United Arab Emirates"


def _find_address_by_local_id(local_address_id):
	if not local_address_id or not frappe.db.has_column("Address", "nozom_local_address_id"):
		return None
	return frappe.db.get_value("Address", {"nozom_local_address_id": local_address_id}, "name")


def _find_address_by_idempotency(key):
	if not key or not frappe.db.has_column("Address", "nozom_address_idempotency_key"):
		return None
	return frappe.db.get_value("Address", {"nozom_address_idempotency_key": key}, "name")


def _find_primary_address_for_customer(customer_name):
	if not customer_name:
		return None
	# Prefer Customer.customer_primary_address
	if frappe.db.has_column("Customer", "customer_primary_address"):
		primary = frappe.db.get_value("Customer", customer_name, "customer_primary_address")
		if primary:
			return primary
	# Fallback: first Address linked to Customer
	links = frappe.get_all(
		"Dynamic Link",
		filters={"link_doctype": "Customer", "link_name": customer_name, "parenttype": "Address"},
		fields=["parent"],
		limit=1,
	)
	return links[0].parent if links else None


def _sync_customer_address(customer_name, payload):
	"""
	Create or update Address linked to Customer after customer sync.
	Never creates Address against a local UUID — always requires server customer name.
	Idempotent via nozom_local_address_id / nozom_address_idempotency_key.
	"""
	line1 = _cstr(payload.get("address_line1") or payload.get("primary_address"))
	if not customer_name or not line1:
		return None

	local_address_id = _cstr(payload.get("local_address_id"))
	server_address_name = _cstr(payload.get("server_address_name"))
	addr_key = None
	if local_address_id:
		addr_key = f"addr:{local_address_id}"
	elif payload.get("idempotency_key"):
		addr_key = f"addr-for:{payload.get('idempotency_key')}"

	existing = None
	if server_address_name and frappe.db.exists("Address", server_address_name):
		existing = server_address_name
	if not existing and local_address_id:
		existing = _find_address_by_local_id(local_address_id)
	if not existing and addr_key:
		existing = _find_address_by_idempotency(addr_key)
	if not existing:
		existing = _find_primary_address_for_customer(customer_name)

	city = _cstr(payload.get("city")) or line1 or "N/A"
	country = _default_address_country(payload)
	values = {
		"address_line1": line1,
		"address_line2": _cstr(payload.get("address_line2")),
		"city": city,
		"state": _cstr(payload.get("state")),
		"pincode": _cstr(payload.get("pincode")),
		"country": country,
		"is_primary_address": 1,
		"is_shipping_address": 1,
	}

	if existing:
		doc = frappe.get_doc("Address", existing)
		for field, value in values.items():
			doc.set(field, value)
		doc.save()
		return doc.name

	doc = frappe.get_doc(
		{
			"doctype": "Address",
			"address_title": _cstr(payload.get("customer_name")) or customer_name,
			"address_type": "Billing",
			**values,
			"links": [{"link_doctype": "Customer", "link_name": customer_name}],
		}
	)
	if addr_key and frappe.db.has_column("Address", "nozom_address_idempotency_key"):
		doc.nozom_address_idempotency_key = addr_key
	if local_address_id and frappe.db.has_column("Address", "nozom_local_address_id"):
		doc.nozom_local_address_id = local_address_id
	doc.insert()

	# Point Customer.customer_primary_address at the new Address when empty
	if frappe.db.has_column("Customer", "customer_primary_address"):
		current_primary = frappe.db.get_value("Customer", customer_name, "customer_primary_address")
		if not current_primary:
			frappe.db.set_value("Customer", customer_name, "customer_primary_address", doc.name, update_modified=False)

	return doc.name


def _customer_sync_result(status, local_id, key, server_name, already=False, address_name=None, **extra):
	out = {
		"status": status,
		"already_existed": already,
		"server_customer_name": server_name,
		"local_customer_id": local_id,
		"idempotency_key": key,
		"server_address_name": address_name,
	}
	out.update(extra)
	return out


def _sync_one_customer(payload):
	local_id = payload.get("local_customer_id") or payload.get("id")
	key = cstr_safe(payload.get("idempotency_key"))
	action = (payload.get("action") or "CREATE").upper()

	if not key:
		return {
			"status": "FAILED",
			"local_customer_id": local_id,
			"error_code": "VALIDATION_FAILED",
			"message": _("Idempotency key is required."),
		}

	existing = _find_customer_by_idempotency(key)
	if existing:
		try:
			address_name = _sync_customer_address(existing, payload)
			return _customer_sync_result(
				"SYNCED", local_id, key, existing, already=True, address_name=address_name
			)
		except Exception as e:
			result = _conflict_or_failed(key, str(e), local_id)
			result["local_customer_id"] = local_id
			result["server_customer_name"] = existing
			return result

	# Mapped local → server from a previous successful create
	if action == "CREATE" and local_id and frappe.db.has_column("Customer", "nozom_local_customer_id"):
		mapped = frappe.db.get_value("Customer", {"nozom_local_customer_id": local_id}, "name")
		if mapped:
			try:
				address_name = _sync_customer_address(mapped, payload)
				return _customer_sync_result(
					"SYNCED", local_id, key, mapped, already=True, address_name=address_name
				)
			except Exception as e:
				result = _conflict_or_failed(key, str(e), local_id)
				result["local_customer_id"] = local_id
				result["server_customer_name"] = mapped
				return result

	savepoint = f"nozom_cust_{frappe.generate_hash(length=10)}"
	frappe.db.savepoint(savepoint)

	try:
		frappe.has_permission("Customer", "create" if action == "CREATE" else "write", throw=True)

		if action == "UPDATE":
			server_name = cstr_safe(payload.get("server_customer_name"))
			if not server_name or server_name.startswith(LOCAL_CUSTOMER_PREFIX):
				frappe.throw(_("Server customer name is required for update."))

			if cint(frappe.db.get_value("Customer", server_name, "disabled")):
				frappe.throw(_("Customer {0} is disabled on the server.").format(server_name))

			# Conflict: do not silently overwrite if tax_id belongs to another customer
			tax_id = cstr_safe(payload.get("tax_id"))
			if tax_id and frappe.db.has_column("Customer", "tax_id"):
				owner = frappe.db.get_value("Customer", {"tax_id": tax_id}, "name")
				if owner and owner != server_name:
					frappe.throw(
						_("Tax ID / TRN {0} already belongs to customer {1}.").format(tax_id, owner),
						title=_("Offline Sync Conflict"),
					)

			doc = frappe.get_doc("Customer", server_name)
			for field in ("customer_name", "customer_type", "mobile_no", "email_id", "tax_id"):
				if payload.get(field) is not None:
					doc.set(field, payload.get(field) or "")
			doc.save()
			address_name = _sync_customer_address(doc.name, payload)
			return _customer_sync_result(
				"SYNCED", local_id, key, doc.name, already=False, address_name=address_name
			)

		# CREATE
		conflicts = _find_existing_customer_conflict(payload)
		if conflicts:
			frappe.throw(conflicts[0], title=_("Offline Sync Conflict"))

		doc = frappe.new_doc("Customer")
		doc.customer_name = payload.get("customer_name")
		doc.customer_type = payload.get("customer_type") or "Individual"
		if payload.get("customer_group"):
			doc.customer_group = payload.get("customer_group")
		if payload.get("territory"):
			doc.territory = payload.get("territory")
		doc.mobile_no = payload.get("mobile_no") or ""
		doc.email_id = payload.get("email_id") or ""
		if payload.get("tax_id") is not None:
			doc.tax_id = payload.get("tax_id") or ""
		if frappe.db.has_column("Customer", "nozom_customer_idempotency_key"):
			doc.nozom_customer_idempotency_key = key
		if frappe.db.has_column("Customer", "nozom_local_customer_id"):
			doc.nozom_local_customer_id = local_id
		doc.insert()

		# Address AFTER customer — never link Address to local UUID
		address_name = _sync_customer_address(doc.name, payload)
		return _customer_sync_result(
			"SYNCED", local_id, key, doc.name, already=False, address_name=address_name
		)
	except Exception as e:
		# Savepoints are invalid after aborting DB errors — fall back to full rollback.
		try:
			frappe.db.rollback(save_point=savepoint)
		except Exception:
			rb_err = _safe_full_rollback()
			if rb_err is not None:
				return {
					"status": "FAILED",
					"idempotency_key": key,
					"local_uuid": local_id,
					"local_customer_id": local_id,
					"error_code": "ROLLBACK_FAILED",
					"uncertain_identity": True,
					"message": _("Customer sync rollback failed: {0}").format(rb_err),
				}
		result = _conflict_or_failed(key, str(e), local_id)
		result["local_customer_id"] = local_id
		if result["status"] == "FAILED":
			frappe.log_error(frappe.get_traceback(), "NOZOM POS Customer Sync")
		return result


def _schema_not_ready_result(exc, *, local_id=None, key=None):
	return {
		"status": "FAILED",
		"error_code": "SCHEMA_NOT_READY",
		"idempotency_key": key,
		"local_uuid": local_id,
		"message": str(exc),
		"administrator": True,
	}


@frappe.whitelist()
def sync_transaction(payload):
	"""
	Idempotent sync for one offline-completed POS sale.

	Creates at most one POS Invoice / Sales Invoice per idempotency_key.
	Physical UNIQUE indexes must already exist — never create schema at runtime.
	"""
	payload = _parse_payload(payload)
	local_id = payload.get("local_uuid") or payload.get("id")
	key = (payload.get("idempotency_key") or "").strip() or None
	try:
		# Fail closed with structured administrator-facing error when indexes missing.
		assert_unique_indexes_ready()
	except Exception as e:
		return _schema_not_ready_result(e, local_id=local_id, key=key)
	return _sync_one_payload(payload)


@frappe.whitelist()
def sync_transactions(payloads):
	"""
	Batch sync for offline queue (Stage 26/28).

	- Not one giant atomic DB transaction
	- Each sale has an independent commit boundary
	- Failed sales do not roll back earlier SYNCED sales
	- Schema DDL is NEVER run from sync endpoints (fail closed on readiness)
	"""
	try:
		assert_unique_indexes_ready()
	except Exception as e:
		return {
			"results": [_schema_not_ready_result(e)],
			"batch_size": 0,
			"synced": 0,
			"failed": 1,
			"conflicts": 0,
			"error_code": "SCHEMA_NOT_READY",
			"message": str(e),
			"administrator": True,
		}
	payloads = _parse_payload_list(payloads)

	if not payloads:
		return {"results": [], "batch_size": 0}

	if len(payloads) > MAX_BATCH_SIZE:
		payloads = payloads[:MAX_BATCH_SIZE]

	results = []
	for raw in payloads:
		try:
			payload = _parse_payload(raw)
		except Exception as e:
			results.append(
				{
					"status": "FAILED",
					"idempotency_key": None,
					"local_uuid": None,
					"error_code": "INVALID_PAYLOAD",
					"message": str(e),
				}
			)
			continue

		results.append(_sync_one_payload(payload))

	return {
		"results": results,
		"batch_size": len(results),
		"synced": len([r for r in results if r.get("status") == "SYNCED"]),
		"failed": len([r for r in results if r.get("status") == "FAILED"]),
		"conflicts": len([r for r in results if r.get("status") == "CONFLICT"]),
	}


@frappe.whitelist()
def sync_customers(payloads):
	"""Idempotent offline customer create/update sync."""
	from nozom_pos.offline_setup import ensure_customer_offline_fields

	ensure_customer_offline_fields()
	payloads = _parse_payload_list(payloads)
	results = []
	for raw in payloads:
		try:
			payload = _parse_payload(raw)
		except Exception as e:
			results.append(
				{
					"status": "FAILED",
					"error_code": "INVALID_PAYLOAD",
					"message": str(e),
				}
			)
			continue
		# Flatten nested payload from client queue rows
		if payload.get("payload") and isinstance(payload.get("payload"), dict):
			merged = {**payload.get("payload"), **payload}
			payload = merged
		results.append(_sync_one_customer(payload))

	return {
		"results": results,
		"synced": len([r for r in results if r.get("status") == "SYNCED"]),
		"failed": len([r for r in results if r.get("status") == "FAILED"]),
		"conflicts": len([r for r in results if r.get("status") == "CONFLICT"]),
	}


def _find_draft_by_idempotency(key):
	if not key:
		return None
	for doctype in ALLOWED_DOCTYPES:
		name = frappe.db.get_value(
			doctype, {"nozom_idempotency_key": key, "docstatus": 0}, "name"
		)
		if name:
			return {"doctype": doctype, "name": name}
	return None


def _sync_one_draft(payload):
	"""Create or update a server Draft (docstatus 0). Never auto-submit."""
	local_id = payload.get("local_uuid") or payload.get("id")
	key = cstr_safe(payload.get("idempotency_key"))
	if not key:
		return {
			"status": "FAILED",
			"local_uuid": local_id,
			"error_code": "VALIDATION_FAILED",
			"message": _("Idempotency key is required."),
		}

	existing = _find_draft_by_idempotency(key)
	server_name = cstr_safe(payload.get("server_draft_name"))
	doctype = payload.get("invoice_doctype") or _resolve_doctype(payload)

	savepoint = f"nozom_draft_{frappe.generate_hash(length=10)}"
	frappe.db.savepoint(savepoint)

	try:
		# Prefer updating an already-mapped draft
		if server_name and frappe.db.exists(doctype, server_name):
			docstatus = frappe.db.get_value(doctype, server_name, "docstatus")
			if cint(docstatus) != 0:
				frappe.throw(
					_("Server draft {0} is no longer a Draft (docstatus={1}).").format(
						server_name, docstatus
					),
					title=_("Offline Sync Conflict"),
				)
			doc = frappe.get_doc(doctype, server_name)
		elif existing:
			doc = frappe.get_doc(existing["doctype"], existing["name"])
		else:
			frappe.has_permission(doctype, "create", throw=True)
			doc = frappe.new_doc(doctype)
			doc.is_pos = 1
			if doctype == "Sales Invoice":
				doc.is_created_using_pos = 1
			doc.nozom_idempotency_key = key

		customer = cstr_safe(payload.get("customer"))
		if customer.startswith(LOCAL_CUSTOMER_PREFIX):
			frappe.throw(
				_("Local customer must sync before the draft."),
				title=_("Offline Sync Conflict"),
			)

		doc.company = payload.get("company")
		doc.pos_profile = payload.get("pos_profile")
		doc.customer = customer
		doc.selling_price_list = payload.get("selling_price_list")
		doc.currency = payload.get("currency")
		doc.conversion_rate = flt(payload.get("conversion_rate") or 1)
		doc.order_notes = payload.get("order_notes") or ""
		if payload.get("nozom_order_number"):
			doc.nozom_order_number = payload.get("nozom_order_number")
		doc.ignore_pricing_rule = 1

		doc.set("items", [])
		for row in payload.get("items") or []:
			_apply_item_row(doc, row)

		if flt(payload.get("additional_discount_percentage")):
			doc.additional_discount_percentage = flt(payload.get("additional_discount_percentage"))
		elif flt(payload.get("discount_amount")):
			doc.discount_amount = flt(payload.get("discount_amount"))

		doc.set_missing_values(for_validate=True)

		if doc.name and not doc.is_new():
			doc.save()
		else:
			doc.insert()

		# Remain Draft — never submit
		return {
			"status": "SYNCED",
			"doctype": doc.doctype,
			"name": doc.name,
			"local_uuid": local_id,
			"idempotency_key": key,
			"docstatus": 0,
		}
	except Exception as e:
		# Savepoints are invalid after aborting DB errors — fall back to full rollback.
		try:
			frappe.db.rollback(save_point=savepoint)
		except Exception:
			rb_err = _safe_full_rollback()
			if rb_err is not None:
				return {
					"status": "FAILED",
					"idempotency_key": key,
					"local_uuid": local_id,
					"error_code": "ROLLBACK_FAILED",
					"uncertain_identity": True,
					"message": _("Draft sync rollback failed: {0}").format(rb_err),
				}
		result = _conflict_or_failed(key, str(e), local_id)
		if result["status"] == "FAILED":
			frappe.log_error(frappe.get_traceback(), "NOZOM POS Draft Sync")
		return result


@frappe.whitelist()
def sync_drafts(payloads):
	"""Idempotent sync of Local Drafts → ERPNext Draft invoices (not submitted)."""
	# Drafts also rely on idempotency uniqueness — fail closed if indexes missing.
	try:
		assert_unique_indexes_ready()
	except Exception as e:
		return {
			"results": [_schema_not_ready_result(e)],
			"synced": 0,
			"failed": 1,
			"conflicts": 0,
			"error_code": "SCHEMA_NOT_READY",
			"message": str(e),
			"administrator": True,
		}
	payloads = _parse_payload_list(payloads)
	results = []
	for raw in payloads:
		try:
			payload = _parse_payload(raw)
		except Exception as e:
			results.append(
				{
					"status": "FAILED",
					"error_code": "INVALID_PAYLOAD",
					"message": str(e),
				}
			)
			continue
		results.append(_sync_one_draft(payload))

	return {
		"results": results,
		"synced": len([r for r in results if r.get("status") == "SYNCED"]),
		"failed": len([r for r in results if r.get("status") == "FAILED"]),
		"conflicts": len([r for r in results if r.get("status") == "CONFLICT"]),
	}


@frappe.whitelist()
def ensure_offline_fields():
	"""Callable from client/migrate to ensure offline custom fields exist."""
	from nozom_pos.offline_setup import (
		ensure_customer_offline_fields,
		ensure_idempotency_fields,
		ensure_order_number_fields,
	)

	return {
		"idempotency": ensure_idempotency_fields(),
		"order_number": ensure_order_number_fields(),
		"customer": ensure_customer_offline_fields(),
	}


@frappe.whitelist()
def find_by_checkout_identity(idempotency_key=None):
	"""Read-only recovery lookup for a durable checkout identity.

	Does not create, submit, or mutate invoices. Used after uncertain
	submission outcomes (timeout / gateway / lost response).

	Stage 58: returns scoped financial detail for deep reconcile.
	Key-only match is never sufficient for success acknowledgment.
	Auth is required before collision disclosure.
	"""
	if frappe.session.user == "Guest":
		frappe.throw(_("Login required."), frappe.PermissionError)

	key = cstr(idempotency_key or "").strip()
	if not key:
		frappe.throw(_("Checkout identity is required."))

	existing = _find_by_idempotency_key(key)
	if not existing:
		return {"found": False, "idempotency_key": key}
	if existing.get("collision"):
		# Authorize before disclosing hit names.
		visible = []
		for hit in existing.get("hits") or []:
			if frappe.has_permission(hit["doctype"], "read", doc=hit["name"]):
				visible.append(hit)
		if not visible:
			frappe.throw(_("Not permitted to access the existing invoice."), frappe.PermissionError)
		return {
			"found": True,
			"collision": True,
			"idempotency_key": key,
			"hits": visible,
		}

	doctype = existing["doctype"]
	name = existing["name"]
	if not frappe.has_permission(doctype, "read", doc=name):
		frappe.throw(_("Not permitted to access the existing invoice."), frappe.PermissionError)

	doc = frappe.get_doc(doctype, name)
	items = []
	for row in doc.get("items") or []:
		items.append(
			{
				"item_code": row.item_code,
				"item_name": row.item_name,
				"qty": flt(row.qty),
				"uom": row.uom,
				"stock_uom": row.stock_uom,
				"conversion_factor": flt(row.conversion_factor) or 1,
				"rate": flt(row.rate),
				"amount": flt(row.amount),
				"price_list_rate": flt(row.price_list_rate),
				"discount_percentage": flt(row.discount_percentage),
				"discount_amount": flt(row.discount_amount),
				"net_rate": flt(row.net_rate),
				"net_amount": flt(row.net_amount),
			}
		)
	payments = []
	for p in doc.get("payments") or []:
		if abs(flt(p.amount)) <= 0.0000001:
			continue
		payments.append(
			{
				"mode_of_payment": p.mode_of_payment,
				"amount": flt(p.amount),
				"account": cstr(p.account or ""),
				"type": cstr(getattr(p, "type", "") or ""),
			}
		)
	taxes = []
	for t in doc.get("taxes") or []:
		taxes.append(
			{
				"charge_type": cstr(t.charge_type or ""),
				"account_head": cstr(t.account_head or ""),
				"rate": flt(t.rate),
				"tax_amount": flt(t.tax_amount),
				"included_in_print_rate": cint(t.included_in_print_rate),
			}
		)
	return {
		"found": True,
		"collision": False,
		"idempotency_key": key,
		"doctype": doctype,
		"name": name,
		"docstatus": cint(doc.docstatus),
		"company": doc.company,
		"pos_profile": getattr(doc, "pos_profile", None),
		"customer": doc.customer,
		"currency": doc.currency,
		"grand_total": flt(doc.grand_total),
		"rounded_total": flt(doc.rounded_total),
		"total": flt(doc.total),
		"paid_amount": flt(doc.paid_amount),
		"change_amount": flt(doc.change_amount),
		"outstanding_amount": flt(doc.outstanding_amount),
		"net_total": flt(doc.net_total),
		"total_taxes_and_charges": flt(doc.total_taxes_and_charges),
		"discount_amount": flt(doc.discount_amount),
		"additional_discount_percentage": flt(doc.additional_discount_percentage),
		"apply_discount_on": cstr(getattr(doc, "apply_discount_on", "") or ""),
		"taxes_and_charges": cstr(getattr(doc, "taxes_and_charges", "") or ""),
		"nozom_pos_opening_entry": getattr(doc, "nozom_pos_opening_entry", None),
		"items": items,
		"payments": payments,
		"taxes": taxes,
	}

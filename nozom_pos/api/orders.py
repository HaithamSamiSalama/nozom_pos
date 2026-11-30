import frappe
from frappe.utils import cint, getdate, flt

from erpnext.selling.page.point_of_sale.point_of_sale import (
	add_doctype_to_results,
	get_invoice_filters,
	order_results_by_posting_date,
)


def build_invoice_filters(doctype, status):
	"""Build past-order list filters for POS Invoice / Sales Invoice.

	Extends ERPNext get_invoice_filters with:
	- Cancelled → docstatus=2
	- All → every POS invoice (no docstatus filter)
	"""
	status = status or "Draft"

	if status == "All":
		# Clear status filter: all POS invoices including cancelled.
		if doctype == "Sales Invoice":
			return {"is_created_using_pos": 1}
		return {}

	if status == "Cancelled":
		if doctype == "Sales Invoice":
			return {"is_created_using_pos": 1, "docstatus": 2}
		# Prefer docstatus over status text so both invoice types stay consistent.
		return {"docstatus": 2}

	return get_invoice_filters(doctype, status)


def _matches_payment_status(invoice, selected):
	# Payment tab filter independent from lifecycle status (e.g. Consolidated).
	if cint(invoice.get("docstatus")) != 1 or cint(invoice.get("is_return")):
		return False
	total = max(0, flt(invoice.get("grand_total")))
	paid = max(0, flt(invoice.get("nozom_collection_paid", invoice.get("paid_amount"))))
	outstanding = max(0, flt(invoice.get("nozom_collection_outstanding", invoice.get("outstanding_amount"))))
	if invoice.get("doctype") == "POS Invoice" and invoice.get("status") == "Consolidated" and "nozom_collection_outstanding" not in invoice:
		outstanding = max(0, total - paid)
	if total <= 0.005 or outstanding <= 0.005:
		return False
	part_paid = paid > 0.005 or total - outstanding > 0.005
	return part_paid if selected == "Partly Paid" else not part_paid


@frappe.whitelist()
def get_past_order_list(
	search_term=None,
	status=None,
	limit=20,
	from_date=None,
	to_date=None,
	current_period_only=0,
	pos_opening_entry=None,
):
	"""
	Same behavior as ERPNext POS past-order list, with status=All support,
	Cancelled (docstatus=2), and Order Number (nozom_order_number) search.
	"""
	fields = [
		"name",
		"grand_total",
		"currency",
		"customer",
		"customer_name",
		"posting_time",
		"posting_date",
		"nozom_order_number",
		"paid_amount",
		"outstanding_amount",
		"status",
		"is_return",
		"docstatus",
		"owner",
	]
	limit = cint(limit) or 20
	search_term = search_term or ""
	status = status or "Draft"
	from_date = str(getdate(from_date)) if from_date else None
	to_date = str(getdate(to_date)) if to_date else None

	if from_date and to_date and from_date > to_date:
		frappe.throw("From Date can not be after To Date")

	opening = None
	if cint(current_period_only):
		# The current cashier opening must be verified server-side; never trust a
		# date window or a user-supplied opening id without checking ownership.
		if not pos_opening_entry:
			frappe.throw("Current POS opening is required for period-only invoices")
		opening = frappe.db.get_value(
			"POS Opening Entry", pos_opening_entry,
			["user", "pos_profile", "company", "period_start_date", "status", "docstatus"], as_dict=True,
		)
		if not opening or opening.user != frappe.session.user or opening.status != "Open" or cint(opening.docstatus) != 1:
			frappe.throw("Current POS opening is not active for this cashier")
		# Strict identity, NOT a timestamp range; no unlinked legacy invoices.
		for invoice_type in ("POS Invoice", "Sales Invoice"):
			if not frappe.db.has_column(invoice_type, "nozom_pos_opening_entry"):
				frappe.throw("POS opening linkage is not installed. Run site migration.")

	def _fetch(doctype, status_value=None, name=None, customer_like=None, order_number_like=None):
		filters = build_invoice_filters(doctype, status_value) if status_value else {}
		if opening:
			filters["nozom_pos_opening_entry"] = pos_opening_entry
			filters["pos_profile"] = opening.pos_profile
			filters["company"] = opening.company

			if doctype == "Sales Invoice":
				filters["is_pos"] = 1
				filters["is_created_using_pos"] = 1
				filters["is_consolidated"] = 0
		if name:
			filters["name"] = ["like", f"%{name}%"]
		if order_number_like:
			filters["nozom_order_number"] = ["like", f"%{order_number_like}%"]

		if from_date and to_date:
			filters["posting_date"] = ["between", [from_date, to_date]]
		elif from_date:
			filters["posting_date"] = [">=", from_date]
		elif to_date:
			filters["posting_date"] = ["<=", to_date]


		query_fields = list(fields)
		if frappe.db.has_column(doctype, "nozom_pos_opening_entry"):
			query_fields.append("nozom_pos_opening_entry")
		kwargs = {
			"filters": filters,
			"fields": query_fields,
			"page_length": max(limit, 1000) if opening or status in ("Partly Paid", "Unpaid") else limit,
		}
		if customer_like:
			kwargs["or_filters"] = {
				"customer_name": ["like", f"%{customer_like}%"],
				"customer": ["like", f"%{customer_like}%"],
			}
		try:
			return frappe.db.get_list(doctype, **kwargs)
		except Exception:
			if opening:
				raise  # never weaken an exact-opening filter on failure
			# Field may not exist yet on older DBs — fall back without it
			safe_fields = [f for f in query_fields if f != "nozom_order_number"]
			kwargs["fields"] = safe_fields
			if order_number_like:
				kwargs["filters"].pop("nozom_order_number", None)
			return frappe.db.get_list(doctype, **kwargs)

	# Payment tabs must also find POS invoices with lifecycle status Consolidated.
	query_status = "All" if status in ("Partly Paid", "Unpaid", "Paid") else status
	pos_invoice_list = []
	sales_invoice_list = []

	if search_term and status:
		pos_invoice_list = add_doctype_to_results(
			"POS Invoice",
				_fetch("POS Invoice", query_status, customer_like=search_term)
			+ 	_fetch("POS Invoice", query_status, name=search_term)
			+ 	_fetch("POS Invoice", query_status, order_number_like=search_term),
		)
		sales_invoice_list = add_doctype_to_results(
			"Sales Invoice",
				_fetch("Sales Invoice", query_status, customer_like=search_term)
			+ 	_fetch("Sales Invoice", query_status, name=search_term)
			+ 	_fetch("Sales Invoice", query_status, order_number_like=search_term),
		)
	elif status:
		pos_invoice_list = add_doctype_to_results("POS Invoice", _fetch("POS Invoice", query_status))
		sales_invoice_list = add_doctype_to_results("Sales Invoice", _fetch("Sales Invoice", query_status))

	# Deduplicate by doctype+name
	seen = set()
	merged = []
	for row in [*pos_invoice_list, *sales_invoice_list]:
		key = (row.get("doctype"), row.get("name"))
		if key in seen:
			continue
		seen.add(key)
		merged.append(row)

	# Exact opening, profile and company are enforced by each query.
	# Direct Sales Invoices are included; consolidated invoices are excluded.


	# Stage73: source-specific posted collections (not the stale POS Invoice paid_amount).
	from nozom_pos.api.period_collection_display import project_consolidated_invoice
	for row in merged:
		if row.get("doctype") == "POS Invoice" and row.get("status") == "Consolidated":
			if not row.get("consolidated_invoice"):
				row["consolidated_invoice"] = frappe.db.get_value("POS Invoice", row["name"], "consolidated_invoice")
			# Stage74: isolate legacy collection projection errors from the list RPC.
			# Never fabricate a paid balance for the inconsistent invoice.
			try:
				projection = project_consolidated_invoice(row)
			except ValueError as exc:
				if str(exc) not in (
					"SOURCE_PAYMENT_TOTAL_INCONSISTENT",
					"SOURCE_COLLECTION_EVIDENCE_MISMATCH",
					"SOURCE_PAYMENT_NOT_SUBMITTED",
					"SOURCE_COLLECTION_EXCEEDS_TOTAL",
				):
					raise
				row["nozom_collection_projection_error"] = str(exc)
				projection = None
			if projection:
				row.update(projection)
	if status in ("Partly Paid", "Unpaid"):
		merged = [row for row in merged if not row.get("nozom_collection_projection_error") and _matches_payment_status(row, status)]
	if status == "Paid":
		merged = [row for row in merged if
			not row.get("nozom_collection_projection_error") and (
				(row.get("nozom_collection_status") == "Paid") or
				((row.get("doctype") != "POS Invoice" or row.get("status") != "Consolidated") and
				 row.get("status") in ("Paid", "Consolidated") and flt(row.get("outstanding_amount")) <= 0.005))]

	invoice_list = order_results_by_posting_date(merged)
	return invoice_list[:limit]

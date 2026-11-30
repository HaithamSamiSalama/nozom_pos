"""Consolidated POS payment posting, conservatively gated OFF by default.

Local source integration candidate, not activated by installation. It requires an
installed NOZOM POS Collection DocType, explicit site flag, cashier's open POS
session, exact accounting reconciliation, and unique request ID.

Do not enable on a production site before Frappe/ERPNext integration tests.
"""
from __future__ import annotations

import re

from .period_collection_allocation import money, preflight_allocation
from .period_external_payment_guard import validate_payment_evidence

REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{15,95}$")


def assert_enabled(*, enabled, schema_present, authorized):
    if not enabled:
        raise ValueError("PRIOR_COLLECTIONS_DISABLED")
    if not schema_present:
        raise ValueError("COLLECTION_SCHEMA_NOT_MIGRATED")
    if not authorized:
        raise ValueError("COLLECTION_PERMISSION_DENIED")


def validate_request_id(request_id):
    if not isinstance(request_id, str) or not REQUEST_ID_RE.fullmatch(request_id):
        raise ValueError("INVALID_REQUEST_ID")
    return request_id


def validate_profile_collection_policy(profile):
    """Account-level opt-in is required independently of the site pilot flag.

    This check does not grant permission to post a collection. Existing
    allocation, posting and closing fail-closed gates remain authoritative.
    """
    if not profile or not int(profile.get("nozom_post_unpaid_on_closing") or 0):
        raise ValueError("POST_UNPAID_ON_CLOSING_DISABLED")
    if not int(profile.get("nozom_allow_previous_period_collections") or 0):
        raise ValueError("PREVIOUS_PERIOD_COLLECTIONS_DISABLED_IN_PROFILE")


def validate_opening(opening, *, user, company, pos_profile):
    if (not opening or int(opening.get("docstatus") or 0) != 1
            or opening.get("status") != "Open"):
        raise ValueError("COLLECTING_OPENING_NOT_OPEN")
    if opening.get("user") != user or opening.get("company") != company:
        raise ValueError("COLLECTING_SESSION_MISMATCH")
    if opening.get("pos_profile") != pos_profile:
        raise ValueError("COLLECTING_PROFILE_MISMATCH")


def verify_payment_entry(pe, *, invoice, company, customer, mode, amount, precision,
                         paid_from_account, paid_to_account):
    """Validate submitted PE evidence; do not accept bare paid_amount alone."""
    if int(pe.get("docstatus") or 0) != 1:
        raise ValueError("PAYMENT_ENTRY_NOT_SUBMITTED")
    if (pe.get("payment_type") != "Receive" or pe.get("party_type") != "Customer"
            or pe.get("party") != customer or pe.get("company") != company
            or pe.get("mode_of_payment") != mode):
        raise ValueError("PAYMENT_PARTY_OR_MODE_MISMATCH")
    # Stage68: verify both accounting legs, not only the invoice allocation.
    # A settled but misrouted PE must not certify a POS drawer receipt.
    if (not paid_from_account or not paid_to_account
            or pe.get("paid_from") != paid_from_account
            or pe.get("paid_to") != paid_to_account):
        raise ValueError("PAYMENT_ACCOUNT_MISMATCH")
    matches = [r for r in pe.get("references") or []
               if r.get("reference_doctype") == "Sales Invoice"
               and r.get("reference_name") == invoice]
    if len(matches) != 1 or money(matches[0].get("allocated_amount"), precision) != money(amount, precision):
        raise ValueError("PAYMENT_ALLOCATION_MISMATCH")
    # The allocated reference alone is not proof that cash reached the receiving
    # account. Fail closed on deductions, residuals, FX differences or a mismatch
    # between the actual payment legs and the collection ledger amount.
    target = money(amount, precision)
    for field in ("paid_amount", "received_amount"):
        raw = pe.get(field)
        if raw is None or money(raw, precision) != target:
            raise ValueError("PAYMENT_SETTLEMENT_AMOUNT_MISMATCH")
    for field in ("unallocated_amount", "difference_amount"):
        raw = pe.get(field)
        if raw is None or money(raw, precision) != 0:
            raise ValueError("PAYMENT_UNSETTLED_BALANCE")
    if pe.get("deductions"):
        raise ValueError("PAYMENT_DEDUCTIONS_NOT_SUPPORTED")
    # A replay must not certify an entry that also pays unrelated documents.
    for ref in pe.get("references") or []:
        if ref is not matches[0] and money(ref.get("allocated_amount") or 0, precision) != 0:
            raise ValueError("PAYMENT_UNEXPECTED_ADDITIONAL_ALLOCATION")


def validate_idempotent_replay(prior, *, pos_invoice, collecting_opening, mode_of_payment, amount):
    if (prior.get("source_pos_invoice") != pos_invoice
            or prior.get("collecting_pos_opening_entry") != collecting_opening
            or prior.get("mode_of_payment") != mode_of_payment
            or money(prior.get("amount")) != money(amount)):
        raise ValueError("REQUEST_ID_PAYLOAD_MISMATCH")
    if prior.get("status") != "Posted" or not prior.get("payment_entry"):
        raise ValueError("REQUEST_ALREADY_PENDING_OR_REVERSED")
    return {"collection": prior.get("name"), "payment_entry": prior.get("payment_entry"),
            "idempotent_replay": True}



def validate_verified_replay(frappe, prior, *, pos_invoice, collecting_opening,
                           mode_of_payment, amount):
    """Idempotency is only a success if the original accounting evidence still exists.

    A posted collection ledger alone is not proof: the linked Payment Entry might
    have been cancelled, reallocated, or the source invoice link could have changed.
    This is read-only, never recreates a payment on replay.
    """
    result = validate_idempotent_replay(
        prior, pos_invoice=pos_invoice, collecting_opening=collecting_opening,
        mode_of_payment=mode_of_payment, amount=amount,
    )
    si_name = prior.get("consolidated_sales_invoice")
    company = prior.get("company")
    customer = prior.get("customer")
    if not si_name or not company or not customer:
        raise ValueError("REPLAY_MISSING_ACCOUNTING_IDENTITY")
    source_si = frappe.db.get_value("POS Invoice", pos_invoice, "consolidated_invoice")
    if source_si != si_name:
        raise ValueError("REPLAY_SOURCE_LINK_CHANGED")
    si = frappe.get_doc("Sales Invoice", si_name)
    if (si.get("docstatus") != 1 or si.get("company") != company
            or si.get("customer") != customer):
        raise ValueError("REPLAY_ACCOUNTING_INVOICE_CHANGED")
    precision = si.precision("outstanding_amount")
    pe = frappe.get_doc("Payment Entry", prior["payment_entry"])
    from erpnext.accounts.doctype.sales_invoice.sales_invoice import get_bank_cash_account
    receiving = get_bank_cash_account(mode_of_payment, company)
    receiving_account = receiving.get("account") if receiving else None
    verify_payment_entry(
        pe.as_dict(), invoice=si_name, company=company, customer=customer,
        mode=mode_of_payment, amount=amount, precision=precision,
        paid_from_account=si.get("debit_to"), paid_to_account=receiving_account,
    )
    return result


def insert_authorized_collection(frappe, collection):
    """Temporarily authorize only the immutable ledger insert after PE submit.

    The collection DocType's before_insert/validate hooks require this flag.
    Always restore the previous value, even if insert fails, so no unrelated
    document in this request inherits write authorization.
    """
    previous = getattr(frappe.flags, "nozom_pos_authorized_collection_write", False)
    frappe.flags.nozom_pos_authorized_collection_write = True
    try:
        collection.insert(ignore_permissions=True)
    finally:
        frappe.flags.nozom_pos_authorized_collection_write = previous


def _row_lock(frappe, doctype, name):
    # Lock ordering: accounting invoice -> source POS invoice -> opening.
    # DocType and name arguments are fixed/parameterized, not client-supplied SQL.
    table = {"Sales Invoice": "tabSales Invoice", "POS Invoice": "tabPOS Invoice",
             "POS Opening Entry": "tabPOS Opening Entry"}[doctype]
    frappe.db.sql(f"SELECT name FROM `{table}` WHERE name = %s FOR UPDATE", (name,))




def resolve_original_opening(frappe, pos):
    """Require one trusted opening for the POS source, including legacy invoices.

    A POS Invoice may have no opening field. Its submitted POS Closing Entry
    provides authoritative evidence for invoices already consolidated.
    Reject missing, ambiguous or conflicting identity rather than guessing.
    """
    recorded = pos.get("nozom_pos_opening_entry") or pos.get("pos_opening_entry")
    refs = frappe.get_all(
        "POS Invoice Reference",
        filters={"pos_invoice": pos.name, "parenttype": "POS Closing Entry"},
        fields=["parent"], limit_page_length=0,
    )
    # Draft closing references are not accounting evidence. Legacy POS invoices
    # may appear in an abandoned draft and a later submitted closing.
    closings = sorted({r.get("parent") for r in refs if r.get("parent")})
    submitted = []
    for name in closings:
        candidate = frappe.get_doc("POS Closing Entry", name)
        if int(candidate.docstatus or 0) == 1:
            submitted.append(candidate)
    if len(submitted) != 1:
        raise ValueError("SOURCE_CLOSING_MISSING_OR_AMBIGUOUS")
    closing = submitted[0]
    resolved = closing.get("pos_opening_entry")
    if not resolved:
        raise ValueError("SOURCE_OPENING_UNKNOWN")
    if recorded and recorded != resolved:
        raise ValueError("SOURCE_OPENING_CONFLICT")
    original = frappe.get_doc("POS Opening Entry", resolved)
    if int(original.docstatus or 0) != 1:
        raise ValueError("SOURCE_OPENING_NOT_SUBMITTED")
    if original.company != pos.company or original.pos_profile != pos.pos_profile:
        raise ValueError("SOURCE_OPENING_COMPANY_OR_PROFILE_MISMATCH")
    if closing.get("pos_profile") and closing.pos_profile != pos.pos_profile:
        raise ValueError("SOURCE_CLOSING_PROFILE_MISMATCH")
    return resolved

def collect_consolidated_pos_payment(*, pos_invoice, collecting_opening, mode_of_payment,
                                     amount, request_id):
    """Site-config-gated internal service. No whitelist or automatic hooking.

    Requires request to execute inside Frappe's normal request transaction.
    Exceptions roll back PE + allocation record together. Does not commit.
    Only one payment method per request; clients can send several unique requests.
    """
    import frappe
    from frappe.utils import now_datetime, getdate, nowdate
    from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry
    from erpnext.accounts.doctype.sales_invoice.sales_invoice import get_bank_cash_account

    request_id = validate_request_id(request_id)
    # Service intentionally restricted to System Manager during pilot; cashier
    # delegation must be implemented with a scoped role/permission policy first.
    authorized = "System Manager" in frappe.get_roles(frappe.session.user)
    # Two independent pilot flags must be set. Never create a PE unless the
    # same opening can also use the validated prior-receipt closing pathway.
    pilot_enabled = (frappe.conf.get("nozom_pos_prior_collections_enabled") is True
                     and frappe.conf.get("nozom_pos_prior_closing_enabled") is True)
    assert_enabled(
        enabled=pilot_enabled,
        schema_present=bool(frappe.db.exists("DocType", "NOZOM POS Collection")),
        authorized=authorized,
    )

    # No unlocked idempotent-success path: wait for the accounting/source/opening
    # locks below, then reread the durable record and verify the submitted PE.
    # Database request_id uniqueness remains the final concurrent-insert arbiter.

    # Resolution pre-lock is only for discovering the accounting invoice name.
    si_name = frappe.db.get_value("POS Invoice", pos_invoice, "consolidated_invoice")
    if not si_name:
        raise ValueError("SOURCE_NOT_CONSOLIDATED")
    _row_lock(frappe, "Sales Invoice", si_name)
    _row_lock(frappe, "POS Invoice", pos_invoice)
    _row_lock(frappe, "POS Opening Entry", collecting_opening)

    # The lock must also protect an existing same-request retry.
    prior = frappe.db.get_value("NOZOM POS Collection", {"request_id": request_id},
                                ["name", "status", "payment_entry", "source_pos_invoice",
                                 "collecting_pos_opening_entry", "mode_of_payment", "amount",
                                 "consolidated_sales_invoice", "company", "customer"], as_dict=True)
    if prior:
        return validate_verified_replay(frappe, prior, pos_invoice=pos_invoice,
                                          collecting_opening=collecting_opening,
                                          mode_of_payment=mode_of_payment, amount=amount)

    pos = frappe.get_doc("POS Invoice", pos_invoice)
    si = frappe.get_doc("Sales Invoice", si_name)
    opening = frappe.get_doc("POS Opening Entry", collecting_opening)
    if pos.consolidated_invoice != si.name or pos.status != "Consolidated":
        raise ValueError("SOURCE_LINK_CHANGED")
    if not frappe.has_permission("POS Invoice", "read", doc=pos):
        raise ValueError("POS_READ_DENIED")
    if not frappe.has_permission("Sales Invoice", "read", doc=si):
        raise ValueError("SI_READ_DENIED")
    if not frappe.has_permission("POS Opening Entry", "read", doc=opening):
        raise ValueError("OPENING_READ_DENIED")
    validate_opening(opening.as_dict(), user=frappe.session.user,
                     company=pos.company, pos_profile=pos.pos_profile)
    if si.currency != pos.currency:
        raise ValueError("CURRENCY_MISMATCH")
    profile = frappe.get_doc("POS Profile", pos.pos_profile)
    validate_profile_collection_policy(profile)
    if not any(p.mode_of_payment == mode_of_payment for p in profile.get("payments") or []):
        raise ValueError("MODE_NOT_IN_PROFILE")
    if not frappe.db.get_value("POS Opening Entry", opening.name, "period_start_date"):
        raise ValueError("MISSING_OPENING_START")
    # Stage59: determine source opening by a durable, submitted closing record.
    # Never infer it from invoice timestamp, owner or the collecting opening.
    original_opening_name = resolve_original_opening(frappe, pos)
    if original_opening_name == opening.name:
        raise ValueError("NOT_PREVIOUS_PERIOD")

    precision = si.precision("outstanding_amount")
    rows = frappe.get_all("POS Invoice", filters={"consolidated_invoice": si.name},
                          fields=["name", "docstatus", "is_return", "company", "customer",
                                  "consolidated_invoice", "outstanding_amount"], limit_page_length=0)
    allocations = frappe.get_all("NOZOM POS Collection",
                                 filters={"consolidated_sales_invoice": si.name,
                                          "status": ["in", ["Pending", "Posted", "Reversed"]]},
                                 fields=["source_pos_invoice", "amount", "status"], limit_page_length=0)
    if any(r.status != "Posted" for r in allocations):
        raise ValueError("UNRECONCILED_COLLECTION_RECORD")
    # ERPNext permits payments to the consolidated Sales Invoice outside POS.
    # They are not attributable to any source POS Invoice without independent
    # reconciliation. Fail closed; outstanding balance alone is insufficient.
    ledger_evidence = frappe.get_all(
        "NOZOM POS Collection",
        filters={"consolidated_sales_invoice": si.name},
        fields=["status", "payment_entry", "amount", "company", "customer"],
        limit_page_length=0,
    )
    pe_refs = frappe.get_all(
        "Payment Entry Reference",
        filters={"reference_doctype": "Sales Invoice", "reference_name": si.name,
                 "parenttype": "Payment Entry"},
        fields=["parent", "parenttype", "reference_doctype", "reference_name",
                "allocated_amount"],
        limit_page_length=0,
    )
    pe_names = sorted({r.parent for r in pe_refs} | {
        r.payment_entry for r in ledger_evidence if r.payment_entry
    })
    pe_rows = frappe.get_all(
        "Payment Entry", filters={"name": ["in", pe_names]},
        fields=["name", "docstatus", "payment_type", "company", "party"],
        limit_page_length=0,
    ) if pe_names else []
    validate_payment_evidence(
        sales_invoice=si.name, ledger_rows=ledger_evidence,
        payment_refs=pe_refs, payments={r.name: r for r in pe_rows},
        precision=precision,
    )
    verdict = preflight_allocation(
        source=pos.as_dict(), group_sources=rows, accounting_invoice=si.as_dict(),
        prior_allocations=allocations, requested_amount=amount, precision=precision,
        verified_posting_contract=True)
    # Authorization is gated by both site flags, System Manager, profile policy,
    # locked invoice/opening, external-PE evidence and allocation consistency.
    # A caller cannot enable authorization through the default public preflight.
    if verdict.get("eligible_for_review") is not True:
        raise ValueError(verdict.get("reason") or "PRECHECK_DENIED")
    if verdict.get("collection_authorized") is not True:
        raise ValueError("COLLECTION_NOT_AUTHORIZED_BY_PREFLIGHT")
    # Strict accounting balance match is enforced by preflight. No silent
    # tolerance for Fantazia-style one-cent differences.
    due = money(si.outstanding_amount, precision)
    pay = money(amount, precision)
    account = get_bank_cash_account(mode_of_payment, si.company).get("account")
    if not account:
        raise ValueError("MISSING_MODE_ACCOUNT")
    pe = get_payment_entry("Sales Invoice", si.name, party_amount=float(pay), bank_account=account)
    pe.mode_of_payment = mode_of_payment
    pe.reference_no = pe.reference_no or f"NOZOM-{request_id}"
    pe.reference_date = pe.reference_date or getdate(nowdate())
    refs = [r for r in pe.get("references") or []
            if r.reference_doctype == "Sales Invoice" and r.reference_name == si.name]
    if len(refs) != 1:
        raise ValueError("INVALID_PAYMENT_ENTRY_TEMPLATE")
    for ref in pe.get("references") or []:
        if ref is not refs[0] and money(ref.get("allocated_amount"), precision) != 0:
            raise ValueError("UNEXPECTED_ADDITIONAL_ALLOCATION")
    refs[0].allocated_amount = float(pay)
    refs[0].outstanding_amount = float(due)
    pe.setup_party_account_field()
    pe.set_missing_values()
    pe.set_exchange_rate(ref_doc=si)
    pe.set_amounts()
    pe.insert(ignore_permissions=True)  # gated System Manager only
    pe.submit()
    verify_payment_entry(pe.as_dict(), invoice=si.name, company=si.company,
                         customer=si.customer, mode=mode_of_payment, amount=pay,
                         precision=precision, paid_from_account=si.debit_to,
                         paid_to_account=account)
    collection = frappe.get_doc({
        "doctype": "NOZOM POS Collection", "request_id": request_id,
        "status": "Posted", "source_pos_invoice": pos.name,
        "consolidated_sales_invoice": si.name,
        "collecting_pos_opening_entry": opening.name,
        "collecting_cashier": frappe.session.user,
        "original_pos_opening_entry": original_opening_name,
        "company": si.company, "customer": si.customer,
        "payment_entry": pe.name, "mode_of_payment": mode_of_payment,
        "amount": float(pay), "currency": si.currency,
        "collection_datetime": now_datetime(),
    })
    insert_authorized_collection(frappe, collection)
    # No explicit commit: Frappe's transaction owns atomic persistence.
    return {"collection": collection.name, "payment_entry": pe.name,
            "idempotent_replay": False}

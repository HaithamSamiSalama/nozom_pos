"""Deterministic, read-only allocation preflight for consolidated POS sources.

Accounting invoice open balance is the AR source of truth. Historical POS source
outstanding is an upper bound, not an authorization to collect. This module
NEVER creates Payment Entries, GL entries, or modifies invoices.
"""
from __future__ import annotations
from decimal import Decimal, ROUND_HALF_UP


def money(value, precision=2):
    if precision < 0 or precision > 6:
        raise ValueError('INVALID_PRECISION')
    quantum = Decimal(1).scaleb(-precision)
    return Decimal(str(value if value is not None else 0)).quantize(quantum, rounding=ROUND_HALF_UP)


def preflight_allocation(*, source, group_sources, accounting_invoice, prior_allocations=(),
                         requested_amount, precision=2, verified_posting_contract=False):
    """Return a safe bound and a *non-authorizing* preflight for one source.

    prior_allocations: durable allocations to source POS invoices, including those
    paid using non-NOZOM workflows if they can be reliably attributed. Unknown
    external allocations MUST block real collection until reconciled.
    """
    def deny(reason, **extra):
        return {'eligible_for_review': False, 'collection_authorized': False,
                'reason': reason, **extra}

    if not source or not accounting_invoice:
        return deny('MISSING_DOCUMENT')
    if int(source.get('docstatus') or 0) != 1 or int(accounting_invoice.get('docstatus') or 0) != 1:
        return deny('UNSUBMITTED_DOCUMENT')
    if int(source.get('is_return') or 0) or int(accounting_invoice.get('is_return') or 0):
        return deny('RETURN_NOT_SUPPORTED')
    if not source.get('name') or source.get('consolidated_invoice') != accounting_invoice.get('name'):
        return deny('INVALID_CONSOLIDATION_LINK')
    if source.get('company') != accounting_invoice.get('company') or source.get('customer') != accounting_invoice.get('customer'):
        return deny('PARTY_MISMATCH')
    if not group_sources:
        return deny('MISSING_GROUP')
    names = [r.get('name') for r in group_sources]
    if len(names) != len(set(names)) or not all(names) or source['name'] not in names:
        return deny('INVALID_GROUP')
    for row in group_sources:
        if row.get('consolidated_invoice') != accounting_invoice['name'] or row.get('company') != source['company'] or row.get('customer') != source['customer'] or int(row.get('docstatus') or 0) != 1:
            return deny('INVALID_GROUP_MEMBER')
    req = money(requested_amount, precision)
    historical_due = money(source.get('outstanding_amount'), precision)
    accounting_due = money(accounting_invoice.get('outstanding_amount'), precision)
    if req <= 0:
        return deny('NON_POSITIVE_AMOUNT')
    if historical_due <= 0:
        return deny('SOURCE_FULLY_PAID')
    if accounting_due <= 0:
        return deny('ACCOUNTING_INVOICE_FULLY_PAID')
    by_source = {name: money(0, precision) for name in names}
    for allocation in prior_allocations:
        name = allocation.get('source_pos_invoice')
        if name not in by_source:
            return deny('UNKNOWN_ALLOCATION_SOURCE')
        amount = money(allocation.get('amount'), precision)
        if amount < 0:
            return deny('REVERSAL_REQUIRES_RECONCILIATION')
        by_source[name] += amount
    remaining = historical_due - by_source[source['name']]
    if remaining <= 0:
        return deny('SOURCE_ALREADY_ALLOCATED')
    if req > remaining:
        return deny('EXCEEDS_SOURCE_REMAINING', source_remaining=str(remaining))
    if req > accounting_due:
        return deny('EXCEEDS_ACCOUNTING_REMAINING', accounting_remaining=str(accounting_due))
    historical_group_due = sum((money(r.get('outstanding_amount'), precision) for r in group_sources), money(0, precision))
    difference = accounting_due - (historical_group_due - sum(by_source.values(), money(0, precision)))
    # Any discrepancy (including one cent) requires authoritative reconciliation.
    if difference != 0:
        return deny('GROUP_BALANCE_MISMATCH', difference=str(difference),
                    source_remaining=str(remaining), accounting_remaining=str(accounting_due))
    return {
        'eligible_for_review': True,
        # Only a trusted internal service may pass verified_posting_contract;
        # the public/default preflight remains strictly read-only.
        'collection_authorized': verified_posting_contract is True,
        'reason': ('PILOT_ACCOUNTING_EVIDENCE_VERIFIED' if verified_posting_contract is True
                   else 'REQUIRES_ATOMIC_POSTING_AND_EXTERNAL_PAYMENT_RECONCILIATION'),
        'source_remaining': str(remaining),
        'accounting_remaining': str(accounting_due),
        'requested_amount': str(req),
    }

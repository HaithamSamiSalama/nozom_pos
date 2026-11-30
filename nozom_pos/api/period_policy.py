"""POS period policy: pure validation and safe default resolution.

This module does not authorize excluding submitted invoices from ERPNext closing.
Never interpret a payment-outstanding invoice as an unfulfilled supply.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Mapping


class PeriodPolicyError(ValueError):
    pass


@dataclass(frozen=True)
class PeriodPolicy:
    post_unpaid_on_closing: bool = True
    allow_previous_period_collections: bool = False
    separate_previous_period_receipts: bool = True
    deferred_posting_available: bool = False
    policy_version: int = 1

    def snapshot(self) -> dict:
        return asdict(self)


def _strict_bool(value, *, label):
    if isinstance(value, bool):
        return value
    if value in (0, 1) and type(value) is int:
        return bool(value)
    if isinstance(value, str) and value in ('0', '1'):
        return value == '1'
    raise PeriodPolicyError(f'INVALID_BOOLEAN:{label}')


def resolve_policy(raw: Mapping | None = None, *, deferred_engine_ready: bool = False) -> PeriodPolicy:
    """Resolve from trusted server configuration, never from cashier request args.

    Unknown configuration is rejected rather than silently ignored.
    A request to disable unpaid posting must fail until a complete ERPNext
    session-membership, tax/stock and timing integration is available.
    """
    if raw is None:
        raw = {}
    if not isinstance(raw, Mapping):
        raise PeriodPolicyError('INVALID_POLICY')
    accepted = {'post_unpaid_on_closing', 'allow_previous_period_collections', 'separate_previous_period_receipts'}
    unexpected = set(raw) - accepted
    if unexpected:
        raise PeriodPolicyError('UNKNOWN_POLICY_KEYS:' + ','.join(sorted(str(v) for v in unexpected)))
    post = _strict_bool(raw.get('post_unpaid_on_closing', True), label='post_unpaid_on_closing')
    collect = _strict_bool(raw.get('allow_previous_period_collections', False), label='allow_previous_period_collections')
    separate = _strict_bool(raw.get('separate_previous_period_receipts', True), label='separate_previous_period_receipts')
    if collect and not separate:
        raise PeriodPolicyError('PRIOR_COLLECTIONS_REQUIRE_SEPARATE_REPORTING')
    if not post and not deferred_engine_ready:
        raise PeriodPolicyError('DEFERRED_POSTING_NOT_IMPLEMENTED')
    return PeriodPolicy(post, collect, separate, bool(deferred_engine_ready))


def invoice_closing_decision(policy: PeriodPolicy, invoice: Mapping) -> str:
    """Current safe behavior: ERPNext closing retains all submitted invoices.

    Status does not prove delivery, and absence of payment cannot indicate
    that an invoice is safe to defer. Future logic needs explicit fulfillment
    evidence and ERPNext override / validation integration.
    """
    if not isinstance(invoice, Mapping):
        raise PeriodPolicyError('INVALID_INVOICE')
    if invoice.get('docstatus') != 1:
        raise PeriodPolicyError('ONLY_SUBMITTED_INVOICES')
    if policy.post_unpaid_on_closing:
        return 'INCLUDE_STANDARD_CLOSING'
    raise PeriodPolicyError('DEFERRAL_REQUIRES_ACCOUNTING_INTEGRATION')


def can_offer_prior_collection(policy: PeriodPolicy, *, source_outstanding: bool, consolidated: bool, server_eligible: bool):
    """UI hint only; never authorizes Payment Entry or bypasses payment gates."""
    return bool(policy.allow_previous_period_collections and source_outstanding and consolidated and server_eligible)

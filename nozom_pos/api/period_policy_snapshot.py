"""Pure, immutable period-policy snapshot contract; no persistence or ERPNext mutations.

A snapshot must eventually be stored by a trusted server process at opening creation.
The fingerprint detects accidental changes, not malicious writes (not a signature).
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Mapping

from nozom_pos.api.period_policy import PeriodPolicyError, resolve_policy


@dataclass(frozen=True)
class SnapshotDecision:
    status: str
    reason: str


def _require_string(value, name):
    if not isinstance(value, str) or not value.strip() or value != value.strip():
        raise PeriodPolicyError('INVALID_' + name.upper())
    if len(value) > 140:
        raise PeriodPolicyError('OVERSIZED_' + name.upper())
    return value


def _canonical(payload):
    return json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def build_opening_policy_snapshot(*, opening_name, company, pos_profile, cashier, raw_policy=None):
    """Build deterministic display/preflight evidence from trusted server inputs.

    Must NOT be built from an arbitrary cashier-supplied configuration payload.
    Does not authorize deferred posting or collections.
    """
    binding = {
        'opening_name': _require_string(opening_name, 'opening_name'),
        'company': _require_string(company, 'company'),
        'pos_profile': _require_string(pos_profile, 'pos_profile'),
        'cashier': _require_string(cashier, 'cashier'),
    }
    policy = resolve_policy(raw_policy).snapshot()
    body = {'schema_version': 1, 'binding': binding, 'policy': policy}
    return {**body, 'fingerprint': hashlib.sha256(_canonical(body).encode('utf-8')).hexdigest()}


def validate_opening_policy_snapshot(snapshot, *, opening_name, company, pos_profile, cashier):
    """Check integrity and exact opening identity; never auto-rebase to new settings."""
    if not isinstance(snapshot, Mapping) or set(snapshot) != {'schema_version', 'binding', 'policy', 'fingerprint'}:
        raise PeriodPolicyError('INVALID_SNAPSHOT_STRUCTURE')
    if type(snapshot['schema_version']) is not int or snapshot['schema_version'] != 1:
        raise PeriodPolicyError('UNKNOWN_SNAPSHOT_VERSION')
    if not isinstance(snapshot['binding'], Mapping) or set(snapshot['binding']) != {'opening_name', 'company', 'pos_profile', 'cashier'}:
        raise PeriodPolicyError('INVALID_BINDING')
    expected = {'opening_name': opening_name, 'company': company, 'pos_profile': pos_profile, 'cashier': cashier}
    for k, v in expected.items():
        _require_string(v, k)
        if snapshot['binding'][k] != v:
            raise PeriodPolicyError('SNAPSHOT_BINDING_MISMATCH:' + k)
    if not isinstance(snapshot['policy'], Mapping):
        raise PeriodPolicyError('INVALID_SNAPSHOT_POLICY')
    allowed_policy_keys = {'post_unpaid_on_closing','allow_previous_period_collections','separate_previous_period_receipts','deferred_posting_available','policy_version'}
    if set(snapshot['policy']) != allowed_policy_keys:
        raise PeriodPolicyError('INVALID_SNAPSHOT_POLICY_KEYS')
    p = snapshot['policy']
    resolved = resolve_policy({k:p[k] for k in ('post_unpaid_on_closing','allow_previous_period_collections','separate_previous_period_receipts')})
    if p != resolved.snapshot():
        raise PeriodPolicyError('SNAPSHOT_UNSUPPORTED_POLICY')
    body = {k:snapshot[k] for k in ('schema_version','binding','policy')}
    fingerprint = hashlib.sha256(_canonical(body).encode('utf-8')).hexdigest()
    if not isinstance(snapshot['fingerprint'], str) or snapshot['fingerprint'] != fingerprint:
        raise PeriodPolicyError('SNAPSHOT_FINGERPRINT_MISMATCH')
    return resolved


def compare_policy_for_opening(snapshot, *, opening_name, company, pos_profile, cashier, current_policy=None):
    """Return a safe policy-drift advisory. Never mutate an already-open period."""
    original = validate_opening_policy_snapshot(snapshot, opening_name=opening_name, company=company, pos_profile=pos_profile, cashier=cashier)
    current = resolve_policy(current_policy)
    if original.snapshot() != current.snapshot():
        return SnapshotDecision('KEEP_ORIGINAL', 'SETTINGS_CHANGED_AFTER_OPENING')
    return SnapshotDecision('KEEP_ORIGINAL', 'SETTINGS_UNCHANGED')

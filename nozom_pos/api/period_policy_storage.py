"""Trusted opening-policy persistence and preview, without implicit schema mutation.

This module intentionally fails closed when a non-default policy is configured but
its storage field has not yet been installed. It never enables deferred posting.
"""
from __future__ import annotations

import json

from nozom_pos.api.period_policy import PeriodPolicyError, resolve_policy
from nozom_pos.api.period_policy_snapshot import (
    build_opening_policy_snapshot,
    validate_opening_policy_snapshot,
)

SNAPSHOT_FIELD = "nozom_period_policy_snapshot"
PROFILE_FLAGS = {
    "nozom_post_unpaid_on_closing": "post_unpaid_on_closing",
    "nozom_allow_previous_period_collections": "allow_previous_period_collections",
}


def _profile_policy(profile, has_field):
    raw = {}
    for fieldname, policy_key in PROFILE_FLAGS.items():
        if has_field("POS Profile", fieldname):
            raw[policy_key] = profile.get(fieldname)
    return resolve_policy(raw)


def _binding(opening):
    return dict(opening_name=opening.name, company=opening.company,
                pos_profile=opening.pos_profile, cashier=opening.user)


def persist_opening_policy(opening, *, get_profile, has_field, write_snapshot):
    """Called on server after opening insert, before submit; no direct DB calls.

    get_profile(name) must return an authoritative POS Profile, not request data.
    write_snapshot(opening, text) is injected and must store the JSON on opening.
    """
    policy = _profile_policy(get_profile(opening.pos_profile), has_field)
    if not has_field("POS Opening Entry", SNAPSHOT_FIELD):
        if policy != resolve_policy():
            raise PeriodPolicyError("POLICY_SNAPSHOT_FIELD_MISSING")
        return {"stored": False, "policy": policy.snapshot(), "reason": "LEGACY_SCHEMA"}
    snapshot = build_opening_policy_snapshot(**_binding(opening), raw_policy={
        "post_unpaid_on_closing": policy.post_unpaid_on_closing,
        "allow_previous_period_collections": policy.allow_previous_period_collections,
        "separate_previous_period_receipts": policy.separate_previous_period_receipts,
    })
    write_snapshot(opening, json.dumps(snapshot, ensure_ascii=False, sort_keys=True))
    return {"stored": True, "policy": policy.snapshot(), "reason": "SNAPSHOT_STORED"}


def opening_policy_context(opening, *, has_field):
    """Report original immutable policy; missing legacy snapshot = safe defaults.

    Does not grant payment or closing rights. Any corruption is an error, never
    silently replaced with current profile settings.
    """
    if not has_field("POS Opening Entry", SNAPSHOT_FIELD):
        return {"stored": False, "policy": resolve_policy().snapshot(), "reason": "LEGACY_SCHEMA"}
    raw = opening.get(SNAPSHOT_FIELD)
    if not raw:
        return {"stored": False, "policy": resolve_policy().snapshot(), "reason": "LEGACY_OPENING"}
    try:
        snapshot = json.loads(raw) if isinstance(raw, str) else raw
    except (ValueError, TypeError) as exc:
        raise PeriodPolicyError("INVALID_STORED_SNAPSHOT_JSON") from exc
    policy = validate_opening_policy_snapshot(snapshot, **_binding(opening))
    return {"stored": True, "policy": policy.snapshot(), "reason": "SNAPSHOT_VERIFIED"}

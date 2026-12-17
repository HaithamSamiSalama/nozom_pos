"""Compatibility whitelist/API surface — implementation in nozom_core.commerce.engine.period_native_draft_site_check.

Stage 04: business logic extracted to nozom_core.commerce.engine.
Preserve historical method paths used by NOZOM POS frontend/offline clients.
"""
from nozom_core.commerce.engine import period_native_draft_site_check as _engine
from nozom_pos._engine_compat import reexport

reexport(_engine, globals())

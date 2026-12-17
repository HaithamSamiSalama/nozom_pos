"""Compatibility whitelist/API surface — implementation in nozom_core.commerce.engine.period_previous_collection_notice.

Stage 04: business logic extracted to nozom_core.commerce.engine.
Preserve historical method paths used by NOZOM POS frontend/offline clients.
"""
from nozom_core.commerce.engine import period_previous_collection_notice as _engine
from nozom_pos._engine_compat import reexport

reexport(_engine, globals())

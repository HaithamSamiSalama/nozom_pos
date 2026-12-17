"""Compatibility re-export — implementation in nozom_core.commerce.engine.printing_pkg.entitlement."""
from nozom_core.commerce.engine.printing_pkg import entitlement as _engine
from nozom_pos._engine_compat import reexport

reexport(_engine, globals())

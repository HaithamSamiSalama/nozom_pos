"""Compatibility re-export — implementation in nozom_core.commerce.engine.printing_pkg.contract."""
from nozom_core.commerce.engine.printing_pkg import contract as _engine
from nozom_pos._engine_compat import reexport

reexport(_engine, globals())

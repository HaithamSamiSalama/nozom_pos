"""Compatibility re-export — implementation in nozom_core.commerce.engine.printing_pkg.permit."""
from nozom_core.commerce.engine.printing_pkg import permit as _engine
from nozom_pos._engine_compat import reexport

reexport(_engine, globals())

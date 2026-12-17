"""Compatibility re-export — implementation in nozom_core.commerce.engine.printing_pkg.offline_jinja."""
from nozom_core.commerce.engine.printing_pkg import offline_jinja as _engine
from nozom_pos._engine_compat import reexport

reexport(_engine, globals())

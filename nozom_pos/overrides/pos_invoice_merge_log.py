"""POS Invoice Merge Log override — implementation in nozom_core.commerce.engine.consolidation."""
from nozom_core.commerce.engine import consolidation as _engine
from nozom_pos._engine_compat import reexport

reexport(_engine, globals())

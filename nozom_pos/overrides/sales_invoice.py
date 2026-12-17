"""Sales Invoice / POS Invoice controller override — implementation in engine.sales_controller."""
from nozom_core.commerce.engine import sales_controller as _engine
from nozom_pos._engine_compat import reexport

reexport(_engine, globals())

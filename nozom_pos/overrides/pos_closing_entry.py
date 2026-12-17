"""POS Closing Entry override — implementation in nozom_core.commerce.engine.closing_session."""
from nozom_core.commerce.engine import closing_session as _engine
from nozom_pos._engine_compat import reexport

reexport(_engine, globals())

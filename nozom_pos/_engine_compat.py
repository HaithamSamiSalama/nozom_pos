# Copyright (c) 2026, NOZOM and contributors
# License: MIT

"""Re-export Core commerce.engine modules onto POS compatibility surfaces.

Python's ``from module import *`` omits names starting with ``_`` unless they
are listed in ``__all__``. After Stage 04 extraction, POS siblings and
historical clients still import those helpers from POS module paths
(e.g. ``nozom_pos.api.catalog._load_profile``).

This binder copies the full Core surface — including underscore helpers —
without duplicating logic and without adding Core→POS dependencies.
"""

from __future__ import annotations

from types import ModuleType
from typing import Any


def reexport(engine_module: ModuleType, destination: dict[str, Any]) -> None:
	"""Bind all public and underscore names from ``engine_module`` into ``destination``."""
	for name in dir(engine_module):
		if name.startswith("__"):
			continue
		destination[name] = getattr(engine_module, name)

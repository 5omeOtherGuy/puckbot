"""Synthetic bot threads and projects for the coordinator tests."""

import tempfile
from pathlib import Path

PRIMARY = 'T-00000000-0000-4000-8000-000000000001'
ROUTINE = 'T-00000000-0000-4000-8000-000000000002'
PROJECT_IDS = {PRIMARY: '00000000-0000-4000-8000-00000000000a', ROUTINE: '00000000-0000-4000-8000-00000000000b'}
SCRATCH = Path(tempfile.gettempdir())


def require(condition, message):
    if not condition:
        raise ValueError(message)

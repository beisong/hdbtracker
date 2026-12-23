"""Make scripts/ importable as top-level modules (the scripts aren't a package).

Importing a script is side-effect free: each guards main() behind `if __name__ == '__main__'`.
"""
import os
import sys

SCRIPTS_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', 'scripts'))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import pytest  # noqa: E402


@pytest.fixture(autouse=True)
def _fake_onemap_login(monkeypatch):
    """Tests never use the real OneMap login from .env."""
    import onemap
    monkeypatch.setattr(onemap, '_token', 'test-token')

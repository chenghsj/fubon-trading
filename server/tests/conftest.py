"""No test may initialize the user's default research, paper ledger, or macOS Keychain."""
from copy import deepcopy
import pytest
import fubon_bridge.ai_key_settings as ai_key_settings_module
import fubon_bridge.app as app_module
import fubon_bridge.chart_analysis as chart_analysis_module


class _IsolatedMemoryKeychain:
    def __init__(self):
        self._data = None

    def read(self):
        return deepcopy(self._data)

    def write(self, value):
        self._data = deepcopy(value)

    def delete(self):
        self._data = None


@pytest.fixture(autouse=True)
def isolated_default_research_root(monkeypatch, tmp_path):
    monkeypatch.setattr(app_module, 'ROOT', tmp_path)
    monkeypatch.delenv('FUBON_DATA_DIR', raising=False)
    mem_keychains = {}
    monkeypatch.setattr(ai_key_settings_module, 'default_ai_keychain',
                        lambda account='gemini': mem_keychains.setdefault(account, _IsolatedMemoryKeychain()))
    for name in ('OPENAI_API_KEY', 'ANTHROPIC_API_KEY'):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(chart_analysis_module, '_DISABLE_LIVE_MODEL_DISCOVERY', True)


@pytest.fixture(autouse=True)
def _fresh_account_quota():
    # The Fubon quota limiter is process-wide; give each test an empty window.
    from fubon_bridge.account_rate import ACCOUNT_READS
    ACCOUNT_READS.reset()
    yield
    ACCOUNT_READS.reset()

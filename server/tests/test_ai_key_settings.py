"""Gemini API Key macOS Keychain settings tests using synthetic secrets, memory store, and real WebAuthn signatures."""
from copy import deepcopy
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from fubon_bridge.ai_key_settings import AiKeySettings
from fubon_bridge.app import create_app
from fubon_bridge.chart_analysis import ChartAnalyzer
from fubon_bridge.config import Config
from fubon_bridge.credential_settings import CredentialSettings
from fubon_bridge.passkeys import PasskeyStore
from test_passkeys import Authenticator, ORIGIN, options, register

SECRET = 'AIzaSyntheticSecretNeverEcho123'
ENV_SECRET = 'AIzaEnvFallbackSecret456'


@pytest.fixture
def ai_runtime(monkeypatch, tmp_path):
    monkeypatch.delenv('GEMINI_API_KEY', raising=False)
    monkeypatch.delenv('GOOGLE_API_KEY', raising=False)

    mem_data = {'value': None}
    store = Mock()
    store.read.side_effect = lambda: deepcopy(mem_data['value'])

    def _write(val):
        mem_data['value'] = deepcopy(val)

    def _delete():
        mem_data['value'] = None

    store.write.side_effect = _write
    store.delete.side_effect = _delete

    cred_store = Mock()
    cred_store.read.return_value = None
    cred_service = CredentialSettings(lambda: cred_store)
    cred_service.available = lambda: True

    ai_service = AiKeySettings(lambda: store)
    ai_service.available = lambda: True

    restart = Mock()
    analyzer = ChartAnalyzer(
        binary_finder=lambda _n, _e: None,
        gemini_key_reader=ai_service.read_key,
    )
    app = create_app(
        Config(),
        launch_token='launch',
        passkey_store=PasskeyStore(tmp_path / 'passkeys.db'),
        credential_store=cred_service,
        ai_key_store=ai_service,
        chart_analyzer=analyzer,
        on_restart=restart,
    )
    with TestClient(app, base_url=ORIGIN) as client:
        auth = Authenticator()
        token, _ = register(client, auth)
        client.headers.update({'Authorization': 'Bearer ' + token, 'Origin': ORIGIN})
        store.reset_mock()
        cred_store.reset_mock()
        yield client, app, auth, store, ai_service, cred_store, restart


def make_ai_body(ai_runtime, **extra):
    client, app, auth, *_ = ai_runtime
    opts = client.post('/api/v1/settings/ai/gemini-key/options', json={}).json()
    auth.counter = getattr(auth, 'counter', 1) + 1
    return {
        'instance_id': app.state.broker.instance_id,
        'request_id': opts['request_id'],
        'credential': auth.credential(opts, counter=auth.counter),
        **extra,
    }


def test_status_requires_session_and_never_exposes_key(ai_runtime):
    client, app, _, store, *_ = ai_runtime
    store.write({'api_key': SECRET})
    store.reset_mock()

    res = client.get('/api/v1/settings/ai/gemini-key')
    assert res.status_code == 200
    assert res.json() == {
        'available': True,
        'keychain_configured': True,
        'env_configured': False,
        'configured': True,
        'source': 'keychain',
        'storage': 'macOS Keychain',
        'instance_id': app.state.broker.instance_id,
    }
    assert res.headers['cache-control'] == 'no-store'
    assert SECRET not in res.text

    store.reset_mock()
    client.headers.pop('Authorization')
    for ep in (
        '/api/v1/settings/ai/gemini-key/options',
        '/api/v1/settings/ai/gemini-key',
        '/api/v1/settings/ai/gemini-key/delete',
    ):
        assert client.post(ep, json={}).status_code == 401
    assert client.get('/api/v1/settings/ai/gemini-key').status_code == 401
    store.read.assert_not_called()
    store.write.assert_not_called()
    store.delete.assert_not_called()


@pytest.mark.parametrize('origin', ['', 'http://127.0.0.1:5179', 'http://localhost:21323', 'https://evil.example'])
def test_origin_check_required_for_ai_key_mutations(ai_runtime, origin):
    client, _, _, store, *_ = ai_runtime
    for ep in (
        '/api/v1/settings/ai/gemini-key/options',
        '/api/v1/settings/ai/gemini-key',
        '/api/v1/settings/ai/gemini-key/delete',
    ):
        assert client.post(ep, json={}, headers={'Origin': origin}).status_code == 403
    store.write.assert_not_called()
    store.delete.assert_not_called()


def test_save_and_delete_require_purpose_bound_session_bound_single_use_passkey(ai_runtime):
    client, app, auth, store, *_ = ai_runtime

    # 1. Login assertion cannot save AI key
    login_opts = options(client, 'authenticate', dict(client.headers))
    bad_login_body = {
        'instance_id': app.state.broker.instance_id,
        'api_key': SECRET,
        'request_id': login_opts['request_id'],
        'credential': auth.credential(login_opts, counter=0),
    }
    assert client.post('/api/v1/settings/ai/gemini-key', json=bad_login_body).status_code == 400

    # 2. Broker credential assertion cannot save AI key
    broker_opts = client.post('/api/v1/settings/credentials/options', json={}).json()
    bad_broker_body = {
        'instance_id': app.state.broker.instance_id,
        'api_key': SECRET,
        'request_id': broker_opts['request_id'],
        'credential': auth.credential(broker_opts, counter=0),
    }
    assert client.post('/api/v1/settings/ai/gemini-key', json=bad_broker_body).status_code == 400

    # 3. Valid assertion bound to another session is rejected & consumed; replay fails
    body = make_ai_body(ai_runtime, api_key=SECRET)
    other_auth = 'Bearer ' + app.state.session.issue()
    assert client.post('/api/v1/settings/ai/gemini-key', json=body, headers={'Authorization': other_auth}).status_code == 400
    assert client.post('/api/v1/settings/ai/gemini-key', json=body).status_code == 400

    # 4. Stale instance_id rejected without calling delete
    del_body = make_ai_body(ai_runtime)
    del_body['instance_id'] = 'stale-instance'
    assert client.post('/api/v1/settings/ai/gemini-key/delete', json=del_body).status_code == 409

    store.write.assert_not_called()
    store.delete.assert_not_called()


@pytest.mark.parametrize(
    'bad_val',
    [None, [], {'api_key': SECRET}, '', '   ', f'{SECRET} with space', f'{SECRET}\nline', 'x' * 4097],
)
def test_invalid_inputs_never_echo_secrets(ai_runtime, bad_val):
    client, _, _, store, *_ = ai_runtime
    body = make_ai_body(ai_runtime, api_key=bad_val)
    res = client.post('/api/v1/settings/ai/gemini-key', json=body)
    assert res.status_code == 400
    assert SECRET not in res.text
    store.write.assert_not_called()


def test_malformed_json_and_oversized_body_never_echo_secrets(ai_runtime):
    client, _, _, store, *_ = ai_runtime
    for raw, expected in [(f'{{"api_key":"{SECRET}"', 400), (SECRET * 1200, 413)]:
        res = client.post(
            '/api/v1/settings/ai/gemini-key',
            content=raw,
            headers={'Content-Type': 'application/json'},
        )
        assert res.status_code == expected
        assert SECRET not in res.text
    store.write.assert_not_called()


def test_keychain_failures_return_503_without_leaking_secret(ai_runtime):
    client, _, _, store, *_ = ai_runtime

    store.write.side_effect = RuntimeError(SECRET)
    res_save = client.post('/api/v1/settings/ai/gemini-key', json=make_ai_body(ai_runtime, api_key=SECRET))
    assert res_save.status_code == 503
    assert SECRET not in res_save.text

    store.delete.side_effect = RuntimeError('delete error')
    res_del = client.post('/api/v1/settings/ai/gemini-key/delete', json=make_ai_body(ai_runtime))
    assert res_del.status_code == 503

    store.read.side_effect = RuntimeError('keychain locked')
    assert client.get('/api/v1/settings/ai/gemini-key').status_code == 503
    # Locked keychain must not crash AI providers listing
    providers = client.get('/api/v1/ai/providers')
    assert providers.status_code == 200


def test_save_immediately_enables_gemini_provider_overrides_env_and_delete_falls_back(
    ai_runtime, monkeypatch
):
    client, app, _, store, _, cred_store, restart = ai_runtime

    # Initially unavailable
    initial_providers = client.get('/api/v1/ai/providers').json()
    gemini_init = next(p for p in initial_providers['providers'] if p['id'] == 'gemini_api')
    assert gemini_init['available'] is False

    # Save with surrounding spaces stripped cleanly
    save_res = client.post('/api/v1/settings/ai/gemini-key', json=make_ai_body(ai_runtime, api_key=f'  {SECRET}  '))
    assert save_res.status_code == 200, save_res.text
    save_json = save_res.json()
    assert save_json['saved'] is True
    assert save_json['keychain_configured'] is True
    assert save_json['source'] == 'keychain'
    assert SECRET not in save_res.text
    assert store.read() == {'api_key': SECRET}

    # Takes effect immediately with zero restart or broker credential touch
    restart.assert_not_called()
    cred_store.write.assert_not_called()
    enabled_providers = client.get('/api/v1/ai/providers').json()
    gemini_after = next(p for p in enabled_providers['providers'] if p['id'] == 'gemini_api')
    assert gemini_after['available'] is True
    assert enabled_providers['default_provider'] == 'gemini_api'

    # Keychain takes precedence over env var when both exist
    monkeypatch.setenv('GEMINI_API_KEY', ENV_SECRET)
    assert app.state.chart_analyzer._gemini_api_key() == SECRET

    # Delete removes Keychain item and falls back to env cleanly
    del_res = client.post('/api/v1/settings/ai/gemini-key/delete', json=make_ai_body(ai_runtime))
    assert del_res.status_code == 200
    del_json = del_res.json()
    assert del_json['deleted'] is True
    assert del_json['keychain_configured'] is False
    assert del_json['env_configured'] is True
    assert del_json['source'] == 'env'
    assert app.state.chart_analyzer._gemini_api_key() == ENV_SECRET

    # Clearing env disables gemini_api again
    monkeypatch.delenv('GEMINI_API_KEY', raising=False)
    after_clear = client.get('/api/v1/ai/providers').json()
    gemini_clear = next(p for p in after_clear['providers'] if p['id'] == 'gemini_api')
    assert gemini_clear['available'] is False
    assert client.get('/api/v1/settings/ai/gemini-key').json()['source'] == 'none'


def test_non_macos_fails_closed_with_409(ai_runtime):
    client, _, _, store, ai_service, *_ = ai_runtime
    ai_service.available = lambda: False

    status_res = client.get('/api/v1/settings/ai/gemini-key')
    assert status_res.status_code == 200
    assert status_res.json()['available'] is False

    for ep in (
        '/api/v1/settings/ai/gemini-key/options',
        '/api/v1/settings/ai/gemini-key',
        '/api/v1/settings/ai/gemini-key/delete',
    ):
        assert client.post(ep, json={}).status_code == 409

    store.write.assert_not_called()
    store.delete.assert_not_called()


@pytest.mark.parametrize('slug,provider', [('openai', 'openai_api'), ('anthropic', 'anthropic_api')])
def test_other_provider_keys_are_isolated_and_purpose_bound(ai_runtime, monkeypatch, slug, provider):
    client, app, auth, gemini_store, *_ = ai_runtime
    monkeypatch.setattr(AiKeySettings, 'available', lambda self: True)
    path = f'/api/v1/settings/ai/{slug}-key'
    assert client.get(path).json()['source'] == 'none'

    # A Gemini assertion cannot save another provider's key.
    assert client.post(path, json=make_ai_body(ai_runtime, api_key=SECRET)).status_code == 400

    def body(**extra):
        opts = client.post(f'{path}/options', json={}).json()
        auth.counter = getattr(auth, 'counter', 1) + 1
        return {'instance_id': app.state.broker.instance_id, 'request_id': opts['request_id'],
                'credential': auth.credential(opts, counter=auth.counter), **extra}

    saved = client.post(path, json=body(api_key=SECRET))
    assert saved.status_code == 200, saved.text
    assert saved.json()['source'] == 'keychain'
    assert SECRET not in saved.text
    gemini_store.write.assert_not_called()
    others = {'openai', 'anthropic'} - {slug}
    assert all(client.get(f'/api/v1/settings/ai/{o}-key').json()['source'] == 'none' for o in others)

    deleted = client.post(f'{path}/delete', json=body())
    assert deleted.json()['source'] == 'none'


def test_non_ascii_api_key_is_rejected():
    import pytest as _pytest
    from fubon_bridge.ai_key_settings import validate_api_key
    from fubon_bridge.keychain import KeychainError as _KeychainError

    with _pytest.raises(_KeychainError):
        validate_api_key("sk-test\uff21key")

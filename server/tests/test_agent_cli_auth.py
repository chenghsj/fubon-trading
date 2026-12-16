"""Agent CLI sign-in settings tests. Uses fake CLI scripts only; never touches real logins."""
import asyncio
import os
from pathlib import Path
import subprocess
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from fubon_bridge.agent_cli_auth import AgentCliAuth, AgentCliError
from fubon_bridge.app import create_app
from fubon_bridge.config import Config
from fubon_bridge.passkeys import PasskeyStore
from test_passkeys import Authenticator, ORIGIN, register


def fake_cli(tmp_path, body):
    path = tmp_path / 'fake cli'
    path.write_text('#!/bin/sh\n' + body + '\n')
    path.chmod(0o755)
    return str(path)


def service(binary, **kwargs):
    return AgentCliAuth(binary_finder=lambda *_: binary, **kwargs)


@pytest.mark.parametrize('body,expected', [
    ('case "$*" in "login --status"|"login status") exit 0;; "auth status --json") echo \'{"loggedIn": true, "email": "a@b.c"}\';; *) exit 9;; esac',
     ['signed_in'] * 3),
    ('case "$*" in "auth status --json") echo \'{"loggedIn": false}\';; esac; exit 1', ['signed_out'] * 3),
    ('echo garbage; exit 7', ['unknown'] * 3),
])
def test_status_maps_each_cli(tmp_path, body, expected):
    result = asyncio.run(service(fake_cli(tmp_path, body)).status())
    assert [row['id'] for row in result] == ['agy', 'codex', 'claude']
    assert [row['state'] for row in result] == expected
    assert all(set(row) == {'id', 'label', 'state'} for row in result)


def test_status_without_binary_and_on_timeout(tmp_path):
    assert {r['state'] for r in asyncio.run(service(None).status())} == {'not_installed'}
    slow = service(fake_cli(tmp_path, 'exec sleep 5'), status_timeout=0.1)
    assert {r['state'] for r in asyncio.run(slow.status())} == {'unknown'}


@pytest.mark.parametrize('cli,expected', [('agy', 'login'), ('codex', 'login'), ('claude', 'auth login')])
def test_login_script_runs_the_fixed_command_and_removes_itself(tmp_path, cli, expected):
    opened = []
    binary = fake_cli(tmp_path, f'printf "%s" "$*" > "{tmp_path}/args"')
    asyncio.run(service(binary, terminal_opener=opened.append, platform='darwin').login(cli))
    script = opened[0]
    assert script.endswith('.command')
    subprocess.run([script], check=True, capture_output=True, env={**os.environ, 'HOME': str(tmp_path)})
    assert (tmp_path / 'args').read_text() == expected
    assert not Path(script).exists()


def test_login_failures():
    opener = Mock(side_effect=OSError('boom'))
    with pytest.raises(AgentCliError, match='無法開啟終端機'):
        asyncio.run(service('/bin/echo', terminal_opener=opener, platform='darwin').login('codex'))
    assert not Path(opener.call_args.args[0]).exists()
    with pytest.raises(AgentCliError, match='僅支援 macOS'):
        asyncio.run(service('/bin/echo', platform='linux').login('codex'))
    with pytest.raises(AgentCliError, match='找不到'):
        asyncio.run(service(None, platform='darwin').login('codex'))


@pytest.mark.parametrize('cli,expected', [('agy', 'logout'), ('codex', 'logout'), ('claude', 'auth logout')])
def test_logout_runs_the_fixed_command(tmp_path, cli, expected):
    asyncio.run(service(fake_cli(tmp_path, f'printf "%s" "$*" > "{tmp_path}/args"')).logout(cli))
    assert (tmp_path / 'args').read_text() == expected


def test_logout_failure_hides_cli_output(tmp_path):
    with pytest.raises(AgentCliError, match='登出失敗') as error:
        asyncio.run(service(fake_cli(tmp_path, 'echo private-token; exit 3')).logout('codex'))
    assert 'private-token' not in str(error.value)


@pytest.fixture
def runtime(tmp_path):
    clis = Mock()
    clis.login, clis.logout = AsyncMock(), AsyncMock()
    clis.status = AsyncMock(return_value=[{'id': 'codex', 'label': 'Codex CLI', 'state': 'signed_in'}])
    clis.login_available.return_value = True
    app = create_app(Config(), launch_token='launch', passkey_store=PasskeyStore(tmp_path / 'passkeys.db'), agent_cli_auth=clis)
    with TestClient(app, base_url=ORIGIN) as client:
        auth = Authenticator()
        token, _ = register(client, auth)
        client.headers.update({'Authorization': 'Bearer ' + token, 'Origin': ORIGIN})
        yield client, app, auth, clis


def assertion(runtime, cli, action):
    client, app, auth, _ = runtime
    opts = client.post('/api/v1/settings/ai/cli/options', json={'cli': cli, 'action': action}).json()
    auth.counter = getattr(auth, 'counter', 1) + 1
    return {'cli': cli, 'action': action, 'instance_id': app.state.broker.instance_id,
            'request_id': opts['request_id'], 'credential': auth.credential(opts, counter=auth.counter)}


def test_routes_require_session_and_origin(runtime):
    client, _, _, clis = runtime
    assert client.get('/api/v1/settings/ai/cli').json()['clis'][0]['state'] == 'signed_in'
    for path in ('/api/v1/settings/ai/cli', '/api/v1/settings/ai/cli/options'):
        assert client.post(path, json={}, headers={'Origin': 'https://evil.example'}).status_code == 403
    client.headers.pop('Authorization')
    assert client.get('/api/v1/settings/ai/cli').status_code == 401
    assert client.post('/api/v1/settings/ai/cli', json={}).status_code == 401
    clis.login.assert_not_called()
    clis.logout.assert_not_called()


@pytest.mark.parametrize('change', [{'action': 'logout'}, {'cli': 'claude'}])
def test_assertion_is_bound_to_cli_and_action(runtime, change):
    client, _, _, clis = runtime
    body = {**assertion(runtime, 'codex', 'login'), **change}
    assert client.post('/api/v1/settings/ai/cli', json=body).status_code == 400
    clis.login.assert_not_called()
    clis.logout.assert_not_called()


def test_login_and_logout_are_single_use(runtime):
    client, _, _, clis = runtime
    for action in ('login', 'logout'):
        body = assertion(runtime, 'codex', action)
        assert client.post('/api/v1/settings/ai/cli', json=body).json() == {'ok': True}
        assert client.post('/api/v1/settings/ai/cli', json=body).status_code == 400
        getattr(clis, action).assert_called_once_with('codex')


def test_invalid_target_and_service_error(runtime):
    client, _, _, clis = runtime
    assert client.post('/api/v1/settings/ai/cli/options', json={'cli': 'rm', 'action': 'login'}).status_code == 400
    clis.logout.side_effect = AgentCliError('Codex CLI 登出失敗')
    res = client.post('/api/v1/settings/ai/cli', json=assertion(runtime, 'codex', 'logout'))
    assert res.status_code == 409 and res.json()['detail'] == 'Codex CLI 登出失敗'

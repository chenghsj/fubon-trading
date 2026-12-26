from datetime import datetime, timedelta, timezone
import io
import json
import zipfile

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from dotenv import dotenv_values
from fastapi.testclient import TestClient
import httpx
import pytest

from fubon_bridge import certificates, sandbox_cert
from fubon_bridge.app import create_app
from fubon_bridge.config import Config
from fubon_bridge.keychain import Keychain
from fubon_bridge.passkeys import PasskeyStore
from fubon_bridge.sandbox_cert import SandboxCertError, download, install, update_env

NOW = datetime(2027, 1, 10, 12, tzinfo=timezone(timedelta(hours=8)))


def pfx(name='10000001', days=100, password='12345678', start=-10):
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, name)])
    cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(key.public_key())
            .serial_number(1).not_valid_before(NOW + timedelta(days=start)).not_valid_after(NOW + timedelta(days=days))
            .sign(key, hashes.SHA256()))
    return serialization.pkcs12.serialize_key_and_certificates(
        b'test', key, cert, None, serialization.BestAvailableEncryption(password.encode()))


def package(**files):
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w') as archive:
        for name, data in files.items():
            archive.writestr(f'test_environment/{name}.pfx', data)
        archive.writestr('manual.pdf', b'%PDF')
    return out.getvalue()


@pytest.fixture(autouse=True)
def fixed_clock(monkeypatch):
    monkeypatch.setattr(certificates, 'now', lambda: NOW)


@pytest.mark.parametrize('delta,days_left,expired', [
    (timedelta(days=30), 30, False),
    (timedelta(hours=11), 0, False),   # 同一天稍晚
    (timedelta(hours=13), 1, False),   # 跨過台北午夜就算隔天
    (timedelta(hours=-1), 0, True),
    (timedelta(days=-3), -3, True),
])
def test_days_left_follow_the_taipei_calendar(tmp_path, delta, days_left, expired):
    file = tmp_path / 'a.pfx'
    file.write_bytes(pfx(days=delta / timedelta(days=1)))
    row, = certificates.certificate_rows(Config(mode='sandbox', test_id='x', test_cert_path=str(file)))
    assert (row['days_left'], row['expired'], row['readable']) == (days_left, expired, True)


def test_endpoint_reports_dates_only_and_never_opens_the_keychain(tmp_path, monkeypatch):
    monkeypatch.setattr(Keychain, 'read', lambda _: pytest.fail('expiry must not read the Keychain'))
    folder = tmp_path / 'A123456789'
    folder.mkdir()
    (folder / 'live.p12').write_bytes(pfx('A123456789', 20, 'secret-pass'))
    app = create_app(Config(), passkey_store=PasskeyStore(tmp_path / 'p.db'))
    with TestClient(app) as client:
        assert client.get('/api/v1/settings/certificates').status_code == 401
        client.headers['Authorization'] = 'Bearer ' + app.state.session.issue()
        assert client.get('/api/v1/settings/certificates').json()['certificates'] == []
        app.state.broker.config = Config(mode='paper', personal_id='A123456789', api_key='k', cert_password='secret-pass',
                                         cert_path=str(folder / 'live.p12'), test_id='1', test_cert_path=str(tmp_path / 'missing.pfx'))
        body = client.get('/api/v1/settings/certificates').json()
    live, test = body['certificates']
    assert (live['kind'], live['days_left']) == ('production', 20)
    assert (test['kind'], test['readable'], test['expires_at']) == ('test', False, None)
    assert not any(secret in json.dumps(body) for secret in ('A123456789', 'secret-pass', 'live.p12'))


def test_wrong_password_is_unreadable_and_not_logged(tmp_path, caplog):
    file = tmp_path / 'A123456789.p12'
    file.write_bytes(pfx(password='right'))
    row, = certificates.certificate_rows(Config(mode='paper', cert_path=str(file), cert_password='wrong-pass'))
    assert not row['readable']
    assert 'A123456789' not in caplog.text and 'wrong-pass' not in caplog.text


def test_install_picks_the_latest_valid_certificate_and_keeps_other_settings(tmp_path):
    env = tmp_path / '.env'
    env.write_text("# 註解\nFUBON_MODE=paper\nFUBON_TEST_ID=old\nFUBON_TEST_CERT_PATH='/old.pfx'\nFUBON_MAX_ORDER_QUANTITY=3\n")
    data = package(expired=pfx('10000001', -1), best=pfx('10000003', 90), sooner=pfx('10000002', 30),
                   future=pfx('10000004', 900, start=5), other=pfx('10000005', 999, 'unknown'))
    assert '已安裝' in install(tmp_path, data, NOW)
    values = dotenv_values(env)
    installed = tmp_path / '.sandbox' / '10000003.pfx'
    assert values == dict(FUBON_MODE='paper', FUBON_TEST_ID='10000003', FUBON_TEST_CERT_PATH=str(installed.resolve()),
                          FUBON_MAX_ORDER_QUANTITY='3')
    assert env.read_text().startswith('# 註解\n')
    assert installed.stat().st_mode & 0o777 == 0o600 and env.stat().st_mode & 0o777 == 0o600
    before = env.read_text(), installed.stat().st_mtime_ns
    assert '已是最新' in install(tmp_path, data, NOW)
    assert before == (env.read_text(), installed.stat().st_mtime_ns)


def test_install_replaces_a_certificate_that_does_not_match_the_id(tmp_path):
    (tmp_path / 'c.pfx').write_bytes(pfx('10000009', 500))
    (tmp_path / '.env').write_text(f"FUBON_TEST_ID=other\nFUBON_TEST_CERT_PATH={tmp_path / 'c.pfx'}\n")
    assert '已安裝' in install(tmp_path, package(a=pfx('10000001')), NOW)


def test_shared_env_keeps_the_certificate_beside_the_real_file(tmp_path):
    main, worktree = tmp_path / 'main', tmp_path / 'worktree'
    main.mkdir()
    worktree.mkdir()
    (main / '.env').write_text('FUBON_MODE=paper\n')
    (worktree / '.env').symlink_to(main / '.env')
    install(worktree, package(a=pfx('10000001')), NOW)
    assert (worktree / '.env').is_symlink() and not (worktree / '.sandbox').exists()
    assert dotenv_values(main / '.env')['FUBON_TEST_CERT_PATH'] == str((main / '.sandbox' / '10000001.pfx').resolve())


@pytest.mark.parametrize('data,message', [
    (b'not a zip', '無法讀取'),
    (package(), '找不到'),
    (package(a=pfx('../../evil')), '找不到'),
    (package(a=pfx(days=-1)), '不在有效期'),
])
def test_unusable_package_changes_nothing(tmp_path, data, message):
    (tmp_path / '.env').write_text('FUBON_MODE=paper\n')
    with pytest.raises(SandboxCertError, match=message):
        install(tmp_path, data, NOW)
    assert (tmp_path / '.env').read_text() == 'FUBON_MODE=paper\n'
    assert not (tmp_path / '.sandbox').exists()


def test_env_values_survive_quotes_spaces_and_missing_newline(tmp_path):
    path = "/Users/a b/it's\\x/1.pfx"
    env = tmp_path / '.env'
    env.write_text(update_env('export FUBON_TEST_ID = old\nA=1', dict(FUBON_TEST_ID='2', FUBON_TEST_CERT_PATH=path)))
    assert dotenv_values(env) == dict(FUBON_TEST_ID='2', A='1', FUBON_TEST_CERT_PATH=path)


def test_download_is_pinned_and_bounded(monkeypatch):
    seen = []

    def serve(status, content=b'zip', headers=None):
        def handler(request):
            seen.append(str(request.url))
            return httpx.Response(status, content=content, headers=headers)
        return httpx.Client(transport=httpx.MockTransport(handler))
    assert download(serve(200)) == b'zip'
    with pytest.raises(SandboxCertError, match='302'):
        download(serve(302, headers={'location': 'https://example.com/x.zip'}))
    monkeypatch.setattr(sandbox_cert, 'MAX_PACKAGE_BYTES', 2)
    with pytest.raises(SandboxCertError, match='大小異常'):
        download(serve(200))
    assert set(seen) == {sandbox_cert.PACKAGE_URL}

"""憑證到期日。只讀本機檔案；身分、路徑與密碼不離開這個模組。"""
import logging
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives.serialization import pkcs12

from .mapping import TAIPEI, now

# 官方測試包公開的憑證密碼
TEST_CERT_PASSWORD = "12345678"
MAX_CERT_BYTES = 1_000_000


def parse_certificate(data, password):
    """回傳與私鑰成對的憑證；讀不出來一律是 ValueError，訊息不含憑證內容。"""
    try:
        _, cert, _ = pkcs12.load_key_and_certificates(data, password.encode("utf-8"))
    except Exception:
        raise ValueError("無法讀取憑證檔案") from None
    if cert is None:
        raise ValueError("憑證檔案內沒有可用的憑證")
    return cert


def common_name(cert):
    names = cert.subject.get_attributes_for_oid(x509.NameOID.COMMON_NAME)
    return str(names[0].value) if len(names) == 1 else ""


def expiry(cert):
    return cert.not_valid_after_utc.astimezone(TAIPEI)


def _row(kind, path, password):
    row = dict(kind=kind, readable=False, expires_at=None, days_left=None, expired=None)
    try:
        file = Path(path).expanduser()
        if file.stat().st_size > MAX_CERT_BYTES:
            raise ValueError("憑證檔案過大")
        end = expiry(parse_certificate(file.read_bytes(), password))
    except (OSError, ValueError):
        # 例外可能帶有含身分證字號的路徑，只記種類
        logging.getLogger(__name__).warning("certificate expiry unavailable: %s", kind)
        return row
    current = now()
    # 剩餘天數以台北日期計：到期當天是 0
    return row | dict(readable=True, expires_at=end.isoformat(), expired=end <= current,
                      days_left=(end.date() - current.astimezone(TAIPEI).date()).days)


def certificate_rows(config):
    """正式憑證只有 paper／live 登入後才在設定裡；不為了效期另外讀 Keychain。"""
    rows = []
    if config.mode in {"paper", "live"} and config.cert_path and config.cert_password:
        rows.append(_row("production", config.cert_path, config.cert_password))
    if config.test_id and config.test_cert_path:
        rows.append(_row("test", config.test_cert_path, TEST_CERT_PASSWORD))
    return rows

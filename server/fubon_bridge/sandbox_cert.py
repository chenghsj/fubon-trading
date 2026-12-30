"""下載富邦官方測試包，把效期最長的測試憑證裝進這個工作目錄。不碰正式憑證與 Keychain。"""
import io
import os
from pathlib import Path
import re
import sys
import tempfile
import zipfile
import zlib

from dotenv import dotenv_values
import httpx

from .certificates import MAX_CERT_BYTES, TEST_CERT_PASSWORD, common_name, expiry, parse_certificate
from .config import ROOT
from .mapping import now

PACKAGE_URL = "https://www.fbs.com.tw/TradeAPI_SDK/sample_code/test_environment.zip"
MAX_PACKAGE_BYTES = 20_000_000
MAX_ENTRIES = 200


class SandboxCertError(RuntimeError):
    pass


def download(client=None):
    owned = client is None
    client = client or httpx.Client(timeout=30, follow_redirects=False, trust_env=True)
    try:
        with client.stream("GET", PACKAGE_URL) as response:
            if response.status_code != 200:
                raise SandboxCertError(f"下載測試包失敗（HTTP {response.status_code}）")
            data = bytearray()
            for chunk in response.iter_bytes():
                data.extend(chunk)
                if len(data) > MAX_PACKAGE_BYTES:
                    raise SandboxCertError("測試包大小異常，已停止下載")
            return bytes(data)
    except httpx.HTTPError as error:
        raise SandboxCertError(f"下載測試包失敗（{type(error).__name__}）") from None
    finally:
        if owned:
            client.close()


def newest_certificate(package, current):
    """從測試包挑目前有效、到期最晚的憑證，回傳 (ID, 到期時間, 檔案內容)。只在記憶體解壓。"""
    found, readable = [], 0
    try:
        with zipfile.ZipFile(io.BytesIO(package)) as archive:
            for info in archive.infolist()[:MAX_ENTRIES]:
                if info.is_dir() or not info.filename.lower().endswith((".pfx", ".p12")) or info.file_size > MAX_CERT_BYTES:
                    continue
                data = archive.read(info)
                try:
                    cert = parse_certificate(data, TEST_CERT_PASSWORD)
                except ValueError:
                    continue
                name = common_name(cert)
                # ID 會成為檔名與 .env 內容，只接受英數字
                if not re.fullmatch(r"[A-Za-z0-9]{1,32}", name):
                    continue
                readable += 1
                if cert.not_valid_before_utc <= current < cert.not_valid_after_utc:
                    found.append((expiry(cert), name, data))
    except (zipfile.BadZipFile, zlib.error, NotImplementedError, RuntimeError, EOFError, OSError):
        raise SandboxCertError("測試包內容無法讀取") from None
    if not found:
        raise SandboxCertError("測試包裡的憑證都不在有效期內，需等富邦更新測試包" if readable
                               else "測試包裡找不到可讀取的測試憑證")
    end, name, data = max(found, key=lambda item: item[:2])
    return name, end, data


def installed_expiry(env_path):
    """目前設定的測試憑證到期時間；沒設定、檔案不在，或 ID 與憑證不成對時為 None。"""
    values = dotenv_values(env_path) if env_path.is_file() else {}
    test_id, path = values.get("FUBON_TEST_ID"), values.get("FUBON_TEST_CERT_PATH")
    if not test_id or not path:
        return None
    try:
        cert = parse_certificate(Path(path).expanduser().read_bytes(), TEST_CERT_PASSWORD)
    except (OSError, ValueError):
        return None
    return expiry(cert) if common_name(cert) == test_id else None


def write_private(path, data):
    """同資料夾暫存檔（權限 600）再換上，中斷時不留半份檔案。"""
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    try:
        with os.fdopen(handle, "wb") as file:
            file.write(data)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


def update_env(text, values):
    """只改指定的鍵，其餘內容原樣保留。"""
    for key, value in values.items():
        quoted = "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"
        line = f"{key}={quoted}"
        pattern = re.compile(rf"^[ \t]*(?:export[ \t]+)?{re.escape(key)}[ \t]*=.*$", re.M)
        text, count = pattern.subn(lambda _: line, text)
        if not count:
            text += ("" if not text or text.endswith("\n") else "\n") + line + "\n"
    return text


def install(root=ROOT, package=None, current=None):
    env_path = (root / ".env").resolve()
    name, end, data = newest_certificate(package if package is not None else download(), current or now())
    installed = installed_expiry(env_path)
    if installed is not None and installed >= end:
        return f"目前的測試憑證已是最新（{installed:%Y-%m-%d} 到期），沒有變更"
    # 跟著實際的 .env 放：.env 若連到別的工作目錄，憑證不能留在可能被清掉的這一個
    folder = env_path.parent / ".sandbox"
    folder.mkdir(mode=0o700, exist_ok=True)
    # 檔名帶 ID：執行中的服務仍用舊 ID，換檔不會讓它拿舊 ID 配新憑證
    target = folder.resolve() / f"{name}.pfx"
    write_private(target, data)
    text = env_path.read_text(encoding="utf-8") if env_path.is_file() else ""
    write_private(env_path, update_env(text, {"FUBON_TEST_ID": name, "FUBON_TEST_CERT_PATH": str(target)}).encode("utf-8"))
    return f"已安裝測試憑證（{end:%Y-%m-%d} 到期）並更新 .env；執行 pnpm restart 後生效"


def main():
    try:
        print(install())
    except SandboxCertError as error:
        print(f"未更新：{error}", file=sys.stderr)
        return 1
    except (OSError, UnicodeError) as error:
        print(f"未完成：無法寫入設定或憑證（{type(error).__name__}）", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

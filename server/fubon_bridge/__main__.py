import argparse
import logging
import secrets
import sqlite3
import webbrowser
from copy import deepcopy
from dataclasses import replace
from logging.handlers import RotatingFileHandler
from pathlib import Path

import uvicorn
from .app import create_app
from .config import Config, ROOT
from .data_dir import DataDirError, data_paths, migrate_checkout_data
from .mode_settings import ModeSettings
from .watchlist_store import WatchlistStore
from .keychain import KeychainError
from .origins import localhost_ui_origin


def log_mutation_refusals(folder):
    """Refused cancels and price changes go to log/bridge-mutations.log next to the SDK logs."""
    try:
        folder.mkdir(exist_ok=True)
        handler = RotatingFileHandler(folder / "bridge-mutations.log", maxBytes=1_000_000, backupCount=3, encoding="utf-8")
    except OSError:
        return
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logger = logging.getLogger("fubon_bridge.mutations")
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)


# Once a stop is requested, requests already running get this long to finish. Without a
# limit uvicorn waits for every one of them, so a single request that does not return,
# such as a subscription waiting for a market connection, holds the whole stop.
SHUTDOWN_GRACE_SECONDS = 5


class BridgeServer(uvicorn.Server):
    async def shutdown(self, sockets=None):
        # uvicorn waits for open connections before it shuts the application down, and an
        # event stream ends only when its reader leaves. Hang up first, on every kind of stop.
        try:
            self.config.app.state.end_streams()
        finally:
            await super().shutdown(sockets=sockets)


def server_config(app, port):
    log_config = deepcopy(uvicorn.config.LOGGING_CONFIG)
    # With the time on every line, a slow start or stop shows which step took it.
    log_config["formatters"]["default"]["fmt"] = "%(asctime)s %(levelprefix)s %(message)s"
    return uvicorn.Config(app, host='127.0.0.1', port=port, access_log=False,
                          timeout_graceful_shutdown=SHUTDOWN_GRACE_SECONDS, log_config=log_config)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ui-url", help="由 pnpm start 指定本機前端網址")
    parser.add_argument("--no-browser", action="store_true", help="不開啟瀏覽器（僅供自動測試）")
    args = parser.parse_args()
    config_error = "啟動失敗：請檢查模式設定與 Keychain；明文登入欄位已停用，請執行 pnpm credentials set\n"
    try:
        env_config = Config.from_env()
    except (ValueError, KeychainError):
        parser.exit(1, config_error)
    try:
        migrate_checkout_data(ROOT, port=env_config.port)
        paths = data_paths(ROOT)
    except (DataDirError, OSError, sqlite3.Error) as error:
        parser.exit(1, f"啟動失敗：本機資料目錄無法使用：{error}\n")
    try:
        settings = ModeSettings(paths.mode_settings)
        config = settings.apply(env_config)
    except (ValueError, KeychainError):
        parser.exit(1, config_error)
    try:
        target = localhost_ui_origin(args.ui_url or f"http://localhost:{config.port}")
    except ValueError as error:
        parser.error(str(error))
    launch_token = secrets.token_urlsafe(32)
    log_mutation_refusals(Path.cwd() / "log")

    def open_terminal():
        try:
            if not webbrowser.open(target + "/#fubon-launch=" + launch_token):
                print("未能開啟瀏覽器；請確認預設瀏覽器後重啟服務")
        except Exception:
            print("未能開啟瀏覽器；請確認預設瀏覽器後重啟服務")

    first = True
    while True:
        restart_requested = False

        def restart():
            nonlocal restart_requested
            restart_requested = True
            server.should_exit = True

        app = create_app(config, launch_token=launch_token,
                         on_ready=open_terminal if first and not args.no_browser else None,
                         public_origin=target.rstrip('/'), mode_store=settings, on_restart=restart,
                         watchlist_store=WatchlistStore(paths.watchlists))
        server = BridgeServer(server_config(app, config.port))
        server.run()
        # A process signal always wins over a requested mode restart.
        if not restart_requested or server.force_exit or getattr(server, '_captured_signals', []):
            break
        config = settings.apply(replace(config, personal_id='', api_key='', cert_path='', cert_password=''))
        launch_token = secrets.token_urlsafe(32)
        first = False


if __name__ == "__main__":
    main()

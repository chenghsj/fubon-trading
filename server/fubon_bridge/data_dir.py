"""Where non-secret host data lives, and the one-time move out of the checkout.

* FUBON_DATA_DIR (absolute path) always wins.
* The main checkout (`.git` is a directory) uses the OS application data folder.
* Anything else — linked worktrees, test/QA temporary roots — keeps its own
  `server/.*` files, so unreviewed code never opens the real ledger by default.

scripts/dev-fubon-processes.mjs mirrors the mode-settings part of this rule.
"""
from contextlib import closing, contextmanager
from dataclasses import dataclass
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import tempfile

from .passkeys import default_data_dir


class DataDirError(RuntimeError):
    pass


@dataclass(frozen=True)
class DataPaths:
    research: Path
    watchlists: Path
    mode_settings: Path

    @classmethod
    def checkout(cls, root):
        server = Path(root) / "server"
        return cls(server / ".research.sqlite3", server / ".watchlists.json", server / ".mode-settings.json")

    @classmethod
    def directory(cls, path):
        path = Path(path)
        return cls(path / "research.sqlite3", path / "watchlists.json", path / "mode-settings.json")


def data_paths(root):
    override = os.environ.get("FUBON_DATA_DIR", "")
    if override:
        path = Path(override).expanduser()
        if not path.is_absolute():
            raise DataDirError("FUBON_DATA_DIR 必須是絕對路徑")
        return DataPaths.directory(path)
    if (Path(root) / ".git").is_dir():
        return DataPaths.directory(default_data_dir())
    return DataPaths.checkout(root)


@contextmanager
def _exclusive(path):
    with open(path, "a") as handle:
        try:
            import fcntl
        except ImportError:  # Windows
            yield
            return
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def _copy(source, target):
    if source.suffix == ".sqlite3":
        # The backup API includes pages that are still only in the WAL.
        with closing(sqlite3.connect(source, timeout=20)) as src, closing(sqlite3.connect(target)) as dst:
            src.backup(dst)
            if dst.execute("PRAGMA quick_check").fetchone() != ("ok",):
                raise DataDirError(f"{source} 複製後未通過完整性檢查")
    else:
        shutil.copyfile(source, target)
    os.chmod(target, 0o600)


def _listening(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except OSError:
        return False


def migrate_checkout_data(root, *, port=None):
    """Copy the main checkout's old files into the shared folder, once.

    Sources are never modified or removed. Existing destination files are never
    overwritten unless a previous run of this migration was interrupted.
    """
    if os.environ.get("FUBON_DATA_DIR") or not (Path(root) / ".git").is_dir():
        return
    paths = data_paths(root)
    folder = paths.research.parent
    done = folder / ".checkout-data-migrated"
    if done.exists():
        return
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    with _exclusive(folder / ".checkout-data-migration.lock"):
        if done.exists():
            return
        old = DataPaths.checkout(root)
        pairs = [(getattr(old, name), getattr(paths, name)) for name in ("research", "watchlists", "mode_settings")]
        pairs = [(source, target) for source, target in pairs if source.exists()]
        publishing = folder / ".checkout-data-migrating"
        if not pairs and not publishing.exists():
            # Nothing to move, e.g. a fresh clone. The marker is shared by the whole
            # machine, so writing it here would hide another checkout's real data.
            return
        if port is not None and _listening(port):
            raise DataDirError(f"埠 {port} 仍有服務在執行，它可能還在寫入舊資料；請先執行 pnpm stop 再啟動")
        if not publishing.exists():
            for _, target in pairs:
                if target.exists():
                    raise DataDirError(f"{target} 已存在，但尚未完成從專案目錄搬移資料；"
                                       "為避免覆蓋任一份資料，請先確認要保留哪一份並移走另一份")
        with tempfile.TemporaryDirectory(prefix=".migrate-", dir=folder) as staging:
            staged = []
            for source, target in pairs:
                copy = Path(staging) / target.name
                _copy(source, copy)
                staged.append((copy, target))
            # Everything is readable; from here a crash is resumed by copying again.
            publishing.touch()
            for copy, target in staged:
                if target.suffix == ".sqlite3":
                    for suffix in ("-wal", "-shm"):
                        target.with_name(target.name + suffix).unlink(missing_ok=True)
                os.replace(copy, target)
        done.touch()
        publishing.unlink()
        if staged:
            print(f"已將本機資料複製到 {folder}；原本的檔案保留在 {Path(root) / 'server'}")

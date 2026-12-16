import json
import os
import socket
import sqlite3

import pytest

import fubon_bridge.data_dir as module
from fubon_bridge.data_dir import DataDirError, DataPaths, data_paths, migrate_checkout_data


@pytest.fixture
def main_checkout(tmp_path, monkeypatch):
    root, shared = tmp_path / 'repo', tmp_path / 'app-data'
    (root / '.git').mkdir(parents=True)
    (root / 'server').mkdir()
    monkeypatch.setattr(module, 'default_data_dir', lambda: shared)
    return root, shared


def seed(root):
    old = DataPaths.checkout(root)
    with sqlite3.connect(old.research) as db:
        db.execute('CREATE TABLE sample (value TEXT)')
        db.execute("INSERT INTO sample VALUES ('kept')")
    db.close()
    old.watchlists.write_text('{"version": 1, "lists": []}')
    old.mode_settings.write_text(json.dumps(dict(mode='paper', live_enabled=False)))
    return old


def test_main_checkout_uses_the_shared_folder(main_checkout):
    root, shared = main_checkout
    assert data_paths(root) == DataPaths.directory(shared)


@pytest.mark.parametrize('git_file', [True, False])
def test_worktrees_and_temporary_roots_stay_isolated(tmp_path, git_file):
    if git_file:
        (tmp_path / '.git').write_text('gitdir: /elsewhere')
    assert data_paths(tmp_path) == DataPaths.checkout(tmp_path)
    migrate_checkout_data(tmp_path)
    assert list(tmp_path.iterdir()) == ([tmp_path / '.git'] if git_file else [])


def test_override_wins_and_does_not_migrate(main_checkout, tmp_path, monkeypatch):
    root, shared = main_checkout
    seed(root)
    monkeypatch.setenv('FUBON_DATA_DIR', str(tmp_path / 'custom'))
    assert data_paths(root) == DataPaths.directory(tmp_path / 'custom')
    migrate_checkout_data(root)
    assert not shared.exists() and not (tmp_path / 'custom').exists()


def test_relative_override_is_rejected(tmp_path, monkeypatch):
    monkeypatch.setenv('FUBON_DATA_DIR', 'relative')
    with pytest.raises(DataDirError, match='絕對路徑'):
        data_paths(tmp_path)


def test_migration_copies_everything_and_keeps_the_sources(main_checkout):
    root, shared = main_checkout
    old = seed(root)
    migrate_checkout_data(root)
    new = DataPaths.directory(shared)
    with sqlite3.connect(new.research) as db:
        assert db.execute('SELECT value FROM sample').fetchall() == [('kept',)]
    db.close()
    for name in ('watchlists', 'mode_settings'):
        assert getattr(new, name).read_bytes() == getattr(old, name).read_bytes()
    assert old.research.exists()
    assert new.research.stat().st_mode & 0o777 == 0o600


def test_migration_includes_rows_that_are_only_in_the_wal(main_checkout):
    root, shared = main_checkout
    source = DataPaths.checkout(root).research
    db = sqlite3.connect(source)
    try:
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('PRAGMA wal_autocheckpoint=0')
        db.execute('CREATE TABLE sample (value TEXT)')
        db.execute("INSERT INTO sample VALUES ('wal only')")
        db.commit()
        assert source.with_name(source.name + '-wal').stat().st_size > 0
        migrate_checkout_data(root)
    finally:
        db.close()
    copied = sqlite3.connect(DataPaths.directory(shared).research)
    assert copied.execute('SELECT value FROM sample').fetchall() == [('wal only',)]
    copied.close()


def test_migration_runs_once(main_checkout):
    root, shared = main_checkout
    old = seed(root)
    migrate_checkout_data(root)
    new = DataPaths.directory(shared)
    new.watchlists.write_text('newer')
    old.watchlists.write_text('stale')
    migrate_checkout_data(root)
    assert new.watchlists.read_text() == 'newer'


def test_empty_clone_started_first_does_not_block_the_real_migration(main_checkout, tmp_path):
    root, shared = main_checkout
    clone = tmp_path / 'clone'
    (clone / '.git').mkdir(parents=True)
    migrate_checkout_data(clone)
    assert not (shared / '.checkout-data-migrated').exists()
    seed(root)
    migrate_checkout_data(root)
    assert DataPaths.directory(shared).research.exists()


def test_migration_waits_while_another_service_holds_the_api_port(main_checkout):
    root, shared = main_checkout
    seed(root)
    with socket.create_server(('127.0.0.1', 0)) as listener:
        port = listener.getsockname()[1]
        with pytest.raises(DataDirError, match='pnpm stop'):
            migrate_checkout_data(root, port=port)
        assert not any(path.exists() for path in DataPaths.directory(shared).__dict__.values())
        assert not (shared / '.checkout-data-migrated').exists()
    migrate_checkout_data(root, port=port)
    assert (shared / '.checkout-data-migrated').exists()


def test_data_dir_cannot_be_introduced_by_dotenv(tmp_path, monkeypatch):
    import fubon_bridge.config as config_module
    (tmp_path / '.env').write_text(f'FUBON_DATA_DIR={tmp_path / "elsewhere"}\n')
    monkeypatch.setattr(config_module, 'ROOT', tmp_path)
    monkeypatch.setattr(os, 'environ', {'FUBON_MODE': 'demo'})
    before = data_paths(tmp_path)
    config_module.Config.from_env()
    assert data_paths(tmp_path) == before


def test_existing_destination_is_never_overwritten(main_checkout):
    root, shared = main_checkout
    seed(root)
    shared.mkdir()
    target = DataPaths.directory(shared).watchlists
    target.write_text('someone else')
    with pytest.raises(DataDirError, match='已存在'):
        migrate_checkout_data(root)
    assert target.read_text() == 'someone else'
    assert not DataPaths.directory(shared).research.exists()


def test_corrupt_database_publishes_nothing(main_checkout):
    root, shared = main_checkout
    old = seed(root)
    old.research.write_bytes(b'not a database' * 500)
    with pytest.raises(sqlite3.Error):
        migrate_checkout_data(root)
    assert not any(path.exists() for path in DataPaths.directory(shared).__dict__.values())
    assert not (shared / '.checkout-data-migrated').exists()


def test_interrupted_publish_is_resumed(main_checkout, monkeypatch):
    root, shared = main_checkout
    seed(root)
    real, calls = os.replace, []

    def fail_second(source, target):
        calls.append(target)
        if len(calls) == 2:
            raise OSError('power loss')
        real(source, target)

    with monkeypatch.context() as patch:
        patch.setattr(module.os, 'replace', fail_second)
        with pytest.raises(OSError, match='power loss'):
            migrate_checkout_data(root)
    assert not (shared / '.checkout-data-migrated').exists()
    migrate_checkout_data(root)
    assert all(path.exists() for path in DataPaths.directory(shared).__dict__.values())
    assert not (shared / '.checkout-data-migrating').exists()

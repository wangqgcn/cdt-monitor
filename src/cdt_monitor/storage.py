"""Paths, atomic JSON state files and inter-process locks.

Layout (inside the container):
  /config/config.json     user-maintained, read-only for the application
  /data/state/*.json      runtime state written by the application
  /data/state/locks/      fcntl lock files shared by the scheduler, the bot and `docker compose exec`
  /tmp/cdt-monitor/       heartbeat files for the health check
"""
from __future__ import annotations

import contextlib
import copy
import fcntl
import json
import os
import tempfile
from pathlib import Path

from .errors import StateError

_MISSING = object()


def config_path() -> Path:
    return Path(os.environ.get('CDT_CONFIG', '/config/config.json'))


def data_dir() -> Path:
    return Path(os.environ.get('CDT_DATA_DIR', '/data'))


def run_dir() -> Path:
    return Path(os.environ.get('CDT_RUN_DIR', '/tmp/cdt-monitor'))


def state_file(name: str) -> Path:
    return data_dir() / 'state' / name


def ensure_data_dirs() -> None:
    (data_dir() / 'state' / 'locks').mkdir(mode=0o700, parents=True, exist_ok=True)


def atomic_json(path: Path, value) -> None:
    """Write JSON via temp file + fsync + rename so readers never see a partial file."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix='.' + path.name + '.', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(value, f, ensure_ascii=False, indent=2)
            f.write('\n')
            f.flush()
            os.fsync(f.fileno())
        os.chmod(name, 0o600)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def read_json(path: Path, default=_MISSING):
    try:
        with path.open(encoding='utf-8') as f:
            return json.load(f)
    except FileNotFoundError:
        if default is _MISSING:
            raise
        return copy.deepcopy(default)
    except json.JSONDecodeError as error:
        raise StateError(f'{path.name} 不是有效 JSON（第 {error.lineno} 行）') from None


@contextlib.contextmanager
def locked(name: str, wait: bool = False):
    """Exclusive flock on data/state/locks/<name>; yields False when busy and wait is False.

    Every call opens its own file description, so the lock also excludes other threads
    of this process, not only other processes.
    """
    path = data_dir() / 'state' / 'locks' / name
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with path.open('a') as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        except BlockingIOError:
            yield False
            return
        try:
            yield True
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def heartbeat(name: str) -> None:
    directory = run_dir()
    directory.mkdir(parents=True, exist_ok=True)
    (directory / f'heartbeat-{name}').touch()

"""Runtime pause flags, kept apart from the hand-written config.json.

Telegram /pause, /stop and the daily stop timers set paused=true here; /resume, /start_instance
and start timers clear it. `enabled: false` in config.json always wins and can only be changed
by editing the file.
"""
from __future__ import annotations

import datetime as dt

from .errors import StateError
from .storage import atomic_json, read_json, state_file

FILE = 'instances.json'


def load() -> dict:
    data = read_json(state_file(FILE), {})
    if not isinstance(data, dict) or any(
            not isinstance(v, dict) or type(v.get('paused', False)) is not bool for v in data.values()):
        raise StateError(f'{FILE} 格式错误')
    return data


def is_paused(instance_id: str) -> bool:
    return load().get(instance_id, {}).get('paused', False)


def set_paused(instance_id: str, paused: bool, actor: str) -> None:
    """Callers hold actions.lock, so read-modify-write cannot interleave."""
    data = load()
    data[instance_id] = {
        'paused': paused,
        'updated_at': dt.datetime.now().astimezone().isoformat(timespec='seconds'),
        'by': str(actor),
    }
    atomic_json(state_file(FILE), data)


def effective_paused(inst) -> bool:
    return not inst.enabled or is_paused(inst.instance_id)


def status_tag(inst) -> str:
    if not inst.enabled:
        return ' [配置停用]'
    try:
        return ' [暂停]' if is_paused(inst.instance_id) else ''
    except StateError:
        return ' [暂停状态未知]'

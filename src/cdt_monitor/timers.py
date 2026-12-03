"""Daily start/stop timers, stored in data/state/timers.json."""
from __future__ import annotations

import datetime as dt
import logging
import math
import secrets

from . import control, lifecycle, notifier
from .config import HHMM_RE
from .errors import StateError, UserError, safe_error
from .storage import atomic_json, locked, read_json, state_file

LOG = logging.getLogger(__name__)
FILE = 'timers.json'
MAX_TIMERS = 100
LATE_LIMIT_SECONDS = 300
TIMER_ACTIONS = {'start_instance': '开机并恢复监控', 'stop': '暂停监控并关机'}


def next_due(at: str, tz, current: dt.datetime = None) -> float:
    """Timestamp of the next HH:MM in tz strictly after current."""
    if not isinstance(at, str) or not HHMM_RE.fullmatch(at):
        raise UserError('时间格式应为 HH:MM，例如 08:00 或 23:30')
    current = (current or dt.datetime.now(tz)).astimezone(tz)
    hour, minute = map(int, at.split(':'))
    due = current.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if due <= current:
        due += dt.timedelta(days=1)
    return due.timestamp()


def load_timers() -> list:
    timers = read_json(state_file(FILE), [])
    if not isinstance(timers, list):
        raise StateError(f'{FILE} 格式错误')
    ids = set()
    for t in timers:
        valid = (isinstance(t, dict)
                 and t.get('action') in TIMER_ACTIONS
                 and isinstance(t.get('id'), str) and t['id'] not in ids
                 and isinstance(t.get('iid'), str) and t['iid']
                 and isinstance(t.get('at'), str) and HHMM_RE.fullmatch(t['at'])
                 and type(t.get('next_due')) in (int, float) and math.isfinite(t['next_due']))
        if not valid:
            raise StateError(f'{FILE} 数据异常')
        ids.add(t['id'])
    return timers


def save_timers(timers: list) -> None:
    atomic_json(state_file(FILE), timers)


def add_timer(cfg, inst, action: str, at: str, actor: str) -> str:
    """Caller holds actions.lock."""
    if action not in TIMER_ACTIONS:
        raise UserError('不支持的计划操作')
    timers = load_timers()
    if any(t['iid'] == inst.instance_id and t['at'] == at for t in timers):
        raise UserError('该实例在这个时刻已经有计划，请先删除旧计划')
    if len(timers) >= MAX_TIMERS:
        raise UserError(f'最多保存 {MAX_TIMERS} 条定时计划')
    timer_id = secrets.token_hex(6)
    timers.append(dict(id=timer_id, iid=inst.instance_id, action=action, at=at,
                       next_due=next_due(at, cfg.settings.tz), created_by=actor))
    save_timers(timers)
    return timer_id


def delete_timer(timer_id: str) -> None:
    """Caller holds actions.lock."""
    timers = load_timers()
    remaining = [t for t in timers if t['id'] != timer_id]
    if len(remaining) == len(timers):
        raise UserError('计划已经不存在')
    save_timers(remaining)


def run_due_timers(store) -> None:
    with locked('timers.lock') as acquired:
        if not acquired:
            return
        with locked('actions.lock') as acquired:
            if not acquired:
                LOG.info('巡检或控制操作正在执行，下一分钟重试定时计划')
                return
            cfg = store.get()
            tz = cfg.settings.tz
            timers = load_timers()
            for t in sorted(timers, key=lambda item: item['next_due']):
                if lifecycle.stopping.is_set():
                    return
                current = dt.datetime.now(tz)
                if t['next_due'] > current.timestamp():
                    continue
                late = current.timestamp() - t['next_due']
                # Consume before the cloud call: a crash never replays the action.
                t['next_due'] = next_due(t['at'], tz, current)
                save_timers(timers)
                inst = cfg.get(t['iid'])
                if inst is None:
                    LOG.warning('计划 %s 的实例已从配置删除', t['id'])
                    continue
                if late > LATE_LIMIT_SECONDS:
                    notifier.notify(cfg, f'⚠️ 定时计划 {t["id"]}：{inst.label} {t["at"]} 已错过超过 5 分钟，'
                                         '本次跳过，保留下一天计划。')
                    continue
                try:
                    control.execute_control(inst, t['action'], f'timer:{t["id"]}')
                except Exception as error:
                    message = safe_error(error)
                    LOG.error('定时计划 %s 失败：%s', t['id'], message)
                    notifier.notify(cfg, f'⚠️ {inst.label} 定时计划 {t["id"]} 执行失败：{message}。'
                                         '本次不自动重放，请核对状态和监控暂停设置。')
                else:
                    text = (f'⏰ {inst.label} 定时计划 {t["id"]} 已处理：{TIMER_ACTIONS[t["action"]]}。'
                            '请查询实例最终状态。')
                    LOG.info('%s', text)
                    notifier.notify(cfg, text)

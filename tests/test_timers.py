import datetime as dt
import time
from zoneinfo import ZoneInfo

import pytest
from conftest import HK

from cdt_monitor import state, timers
from cdt_monitor.errors import UserError

TZ = ZoneInfo('Asia/Shanghai')


def at(hour, minute, day=2):
    return dt.datetime(2026, 12, day, hour, minute, tzinfo=TZ)


def test_next_due_same_day_and_rollover():
    assert timers.next_due('08:00', TZ, at(7, 59)) == at(8, 0).timestamp()
    assert timers.next_due('08:00', TZ, at(8, 0)) == at(8, 0, day=3).timestamp()
    assert timers.next_due('00:10', TZ, at(23, 30)) == at(0, 10, day=3).timestamp()


def test_next_due_respects_timezone():
    utc_now = dt.datetime(2026, 12, 2, 0, 30, tzinfo=dt.timezone.utc)  # 08:30 in Shanghai
    assert timers.next_due('09:00', TZ, utc_now) == at(9, 0).timestamp()


@pytest.mark.parametrize('bad', ['8:00', '24:00', '12:60', 'noon'])
def test_next_due_rejects_bad_time(bad):
    with pytest.raises(UserError):
        timers.next_due(bad, TZ)


def test_add_rejects_duplicate_slot_and_limit(store, monkeypatch):
    cfg = store.get()
    inst = cfg.get(HK)
    timers.add_timer(cfg, inst, 'stop', '23:00', 'test')
    with pytest.raises(UserError, match='已经有计划'):
        timers.add_timer(cfg, inst, 'start_instance', '23:00', 'test')
    monkeypatch.setattr(timers, 'MAX_TIMERS', 1)
    with pytest.raises(UserError, match='最多'):
        timers.add_timer(cfg, inst, 'start_instance', '08:00', 'test')


def _force_due(seconds_ago):
    items = timers.load_timers()
    items[0]['next_due'] = time.time() - seconds_ago
    timers.save_timers(items)


def test_due_timer_runs_once_and_is_consumed(store, cloud, sent):
    cfg = store.get()
    timers.add_timer(cfg, cfg.get(HK), 'stop', '23:00', 'test')
    _force_due(10)
    timers.run_due_timers(store)
    assert cloud.power_calls == [(HK, 'StopInstance')]
    assert state.is_paused(HK) is True
    assert timers.load_timers()[0]['next_due'] > time.time()
    assert any('定时计划' in text and '已处理' in text for text in sent)

    timers.run_due_timers(store)
    assert len(cloud.power_calls) == 1


def test_late_timer_is_skipped(store, cloud, sent):
    cfg = store.get()
    timers.add_timer(cfg, cfg.get(HK), 'stop', '23:00', 'test')
    _force_due(timers.LATE_LIMIT_SECONDS + 60)
    timers.run_due_timers(store)
    assert cloud.power_calls == []
    assert any('已错过超过 5 分钟' in text for text in sent)
    assert timers.load_timers()[0]['next_due'] > time.time()


def test_failed_timer_is_not_replayed(store, cloud, sent):
    cfg = store.get()
    timers.add_timer(cfg, cfg.get(HK), 'start_instance', '08:00', 'test')
    cloud.traffic['cn-hongkong'] = 999.0
    _force_due(5)
    timers.run_due_timers(store)
    assert any('执行失败' in text and '阈值' in text for text in sent)
    assert timers.load_timers()[0]['next_due'] > time.time()


def test_delete_timer(store):
    cfg = store.get()
    timer_id = timers.add_timer(cfg, cfg.get(HK), 'stop', '23:00', 'test')
    timers.delete_timer(timer_id)
    assert timers.load_timers() == []
    with pytest.raises(UserError):
        timers.delete_timer(timer_id)

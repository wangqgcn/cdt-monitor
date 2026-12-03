import datetime as dt
from zoneinfo import ZoneInfo

import pytest

from cdt_monitor import report
from cdt_monitor.errors import ApiError
from cdt_monitor.storage import read_json, state_file

TZ = ZoneInfo('Asia/Shanghai')


def at(hour, minute, day=2):
    return dt.datetime(2026, 12, day, hour, minute, tzinfo=TZ)


@pytest.mark.parametrize('report_time, current, expected', [
    ('09:00', at(8, 59), None),
    ('09:00', at(9, 0), '2026-12-02'),
    ('09:00', at(9, 10), '2026-12-02'),
    ('09:00', at(9, 11), None),
    ('23:55', at(0, 3, day=3), '2026-12-02'),  # window crosses midnight
])
def test_report_window(report_time, current, expected):
    assert report.report_window_day(report_time, current) == expected


@pytest.fixture
def sends(monkeypatch):
    calls = {'n': 0, 'fail': False}

    def fake_send_report(store):
        calls['n'] += 1
        if calls['fail']:
            raise ApiError('日报所有通知渠道发送失败')
    monkeypatch.setattr(report, 'send_report', fake_send_report)
    return calls


def test_sends_once_per_day(store, sends):
    report.scheduled_report(store, at(8, 30))
    assert sends['n'] == 0
    report.scheduled_report(store, at(9, 0))
    report.scheduled_report(store, at(9, 1))
    assert sends['n'] == 1
    assert read_json(state_file(report.STATE_FILE))['sent'] is True
    report.scheduled_report(store, at(9, 0, day=3))
    assert sends['n'] == 2


def test_gives_up_after_three_failures(store, sends):
    sends['fail'] = True
    for minute in range(6):
        try:
            report.scheduled_report(store, at(9, minute))
        except ApiError:
            pass
    assert sends['n'] == report.MAX_ATTEMPTS


def test_build_report_tolerates_api_failures(store, monkeypatch):
    def boom(*args, **kwargs):
        raise ApiError('x')
    for name in ('describe_instance', 'traffic_by_region', 'instance_bills', 'bill_api'):
        monkeypatch.setattr(report.aliyun, name, boom)
    text = report.build_report(store.get())
    assert '香港' in text and '上海' in text
    assert '账号 intl 当月总账单（税前）: 查询失败' in text

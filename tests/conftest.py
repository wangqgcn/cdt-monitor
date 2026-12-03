import copy
import json
import os

import pytest

from cdt_monitor import aliyun, lifecycle, notifier
from cdt_monitor.config import ConfigStore

HK = 'i-hk001'
SH = 'i-sh001'

SAMPLE = {
    'telegram': {'bot_token': '123456:TEST_token-value', 'chat_id': -100123, 'admin_users': [42]},
    'bark': {'url': ''},
    'settings': {'timezone': 'Asia/Shanghai', 'monitor_interval_seconds': 120,
                 'report_time': '09:00', 'log_level': 'INFO'},
    'accounts': {
        'intl': {'access_key_id': 'AKID-INTL', 'access_key_secret': 'SECRET-INTL', 'site': 'international'},
        'cn': {'access_key_id': 'AKID-CN', 'access_key_secret': 'SECRET-CN', 'site': 'china'},
    },
    'instances': [
        {'name': '香港', 'account': 'intl', 'region': 'cn-hongkong', 'instance_id': HK,
         'traffic_limit_gib': 180, 'enabled': True},
        {'name': '上海', 'account': 'cn', 'region': 'cn-shanghai', 'instance_id': SH,
         'traffic_limit_gib': 18, 'enabled': True},
    ],
}


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    (tmp_path / 'config').mkdir()
    monkeypatch.setenv('CDT_CONFIG', str(tmp_path / 'config' / 'config.json'))
    monkeypatch.setenv('CDT_DATA_DIR', str(tmp_path / 'data'))
    monkeypatch.setenv('CDT_RUN_DIR', str(tmp_path / 'run'))
    lifecycle.stopping.clear()
    yield tmp_path
    lifecycle.stopping.clear()


@pytest.fixture
def raw_config():
    return copy.deepcopy(SAMPLE)


@pytest.fixture
def write_config(env):
    path = env / 'config' / 'config.json'
    counter = {'n': 0}

    def _write(raw):
        path.write_text(json.dumps(raw, ensure_ascii=False) if isinstance(raw, dict) else raw, encoding='utf-8')
        # Make sure every write gets a distinct mtime, whatever the filesystem resolution.
        counter['n'] += 1
        stamp = 1_700_000_000 + counter['n']
        os.utime(path, (stamp, stamp))
        return path
    return _write


@pytest.fixture
def store(write_config, raw_config):
    write_config(raw_config)
    return ConfigStore()


@pytest.fixture
def sent(monkeypatch):
    """Every Telegram/Bark text the code tried to deliver."""
    messages = []

    def fake_send(cfg, text, chat=None, keyboard=None):
        messages.append(text)

    def fake_notify(cfg, text):
        messages.append(text)
        return True

    monkeypatch.setattr(notifier, 'send', fake_send)
    monkeypatch.setattr(notifier, 'notify', fake_notify)
    monkeypatch.setattr(notifier, 'tg', lambda cfg, method, payload, timeout=None: None)
    return messages


class FakeCloud:
    def __init__(self):
        self.traffic = {'cn-hongkong': 10.0, 'cn-shanghai': 1.0}
        self.status = {HK: 'Running', SH: 'Running'}
        self.power_calls = []
        self.power_error = None
        self.traffic_error = None
        self.describe_calls = 0

    def traffic_by_region(self, account):
        if self.traffic_error:
            raise self.traffic_error
        return dict(self.traffic)

    def describe_instance(self, inst):
        self.describe_calls += 1
        status = self.status.get(inst.instance_id)
        return None if status is None else {'InstanceId': inst.instance_id, 'Status': status}

    def power(self, inst, action):
        self.power_calls.append((inst.instance_id, action))
        if self.power_error:
            raise self.power_error


@pytest.fixture
def cloud(monkeypatch):
    fake = FakeCloud()
    monkeypatch.setattr(aliyun, 'traffic_by_region', fake.traffic_by_region)
    monkeypatch.setattr(aliyun, 'describe_instance', fake.describe_instance)
    monkeypatch.setattr(aliyun, 'power', fake.power)
    return fake

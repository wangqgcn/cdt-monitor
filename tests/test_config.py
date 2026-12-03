import json
from pathlib import Path

import pytest

from cdt_monitor.config import ConfigStore, load, parse
from cdt_monitor.errors import ConfigError

EXAMPLE = Path(__file__).resolve().parents[1] / 'config.example.json'


def test_example_config_is_valid():
    cfg = load(EXAMPLE)
    assert [i.name for i in cfg.instances] == ['香港', '上海']
    assert cfg.instances[0].account.bill_endpoint == 'business.ap-southeast-1.aliyuncs.com'
    assert cfg.instances[1].account.currency == 'CNY'


def test_defaults_and_lookup(raw_config):
    del raw_config['settings']
    del raw_config['bark']
    cfg = parse(raw_config)
    assert cfg.settings.timezone == 'Asia/Shanghai'
    assert cfg.settings.monitor_interval_seconds == 120
    assert cfg.bark_url == ''
    assert cfg.bot_id == '123456'
    assert [i.instance_id for i in cfg.find('香港')] == ['i-hk001']
    assert [i.name for i in cfg.find('i-sh001')] == ['上海']
    assert cfg.instances[0].enabled is True


def test_secrets_not_in_repr(raw_config):
    text = repr(parse(raw_config))
    assert 'SECRET-INTL' not in text
    assert 'TEST_token' not in text


def test_comment_keys_are_ignored(raw_config):
    raw_config['_note'] = 'hello'
    raw_config['instances'][0]['_why'] = 'free text'
    parse(raw_config)


def _mutate(raw, fn):
    fn(raw)
    return raw


@pytest.mark.parametrize('mutation, fragment', [
    (lambda c: c.pop('telegram'), '缺少字段 telegram'),
    (lambda c: c['telegram'].update(bot_token='bad'), 'telegram.bot_token'),
    (lambda c: c['telegram'].update(chat_id=0), 'telegram.chat_id'),
    (lambda c: c['telegram'].update(admin_users=[]), 'telegram.admin_users'),
    (lambda c: c['telegram'].update(admin_users=[-5]), 'telegram.admin_users'),
    (lambda c: c['telegram'].update(admin_users=[True]), 'telegram.admin_users'),
    (lambda c: c['settings'].update(timezone='Mars/Base'), 'settings.timezone'),
    (lambda c: c['settings'].update(monitor_interval_seconds=10), 'settings.monitor_interval_seconds'),
    (lambda c: c['settings'].update(report_time='9:00'), 'settings.report_time'),
    (lambda c: c['settings'].update(log_level='LOUD'), 'settings.log_level'),
    (lambda c: c['accounts'].clear(), 'accounts'),
    (lambda c: c['accounts']['intl'].update(site='usa'), 'accounts.intl.site'),
    (lambda c: c['accounts']['intl'].pop('access_key_secret'), 'accounts.intl.access_key_secret'),
    (lambda c: c['instances'][0].update(account='nope'), 'instances[0].account'),
    (lambda c: c['instances'][0].update(region='CN_HK'), 'instances[0].region'),
    (lambda c: c['instances'][0].update(instance_id='hk'), 'instances[0].instance_id'),
    (lambda c: c['instances'][1].update(instance_id='i-hk001'), 'instances[1].instance_id 重复'),
    (lambda c: c['instances'][1].update(name='香港'), 'instances[1].name 重复'),
    (lambda c: c['instances'][1].update(name='i-hk001'), '实例备注不能与其他实例 ID 相同'),
    (lambda c: c['instances'][0].update(traffic_limit_gib=0), 'traffic_limit_gib'),
    (lambda c: c['instances'][0].update(traffic_limit_gib='18'), 'traffic_limit_gib'),
    (lambda c: c['instances'][0].update(traffic_limit_gib=True), 'traffic_limit_gib'),
    (lambda c: c['instances'][0].update(enabled='false'), 'instances[0].enabled'),
    (lambda c: c['instances'][0].update(enable=False), '未知字段：enable'),
    (lambda c: c.update(instances=[]), 'instances'),
    (lambda c: c['bark'].update(url='ftp://x'), 'bark.url'),
])
def test_invalid_config(raw_config, mutation, fragment):
    with pytest.raises(ConfigError) as info:
        parse(_mutate(raw_config, mutation))
    message = str(info.value)
    assert fragment in message
    assert 'SECRET' not in message and 'TEST_token' not in message


def test_load_reports_json_position(write_config):
    path = write_config('{"telegram": }')
    with pytest.raises(ConfigError, match='第 1 行'):
        load(path)


def test_load_missing_file(env):
    with pytest.raises(ConfigError, match='找不到配置文件'):
        load(env / 'config' / 'missing.json')


def test_store_hot_reload_keeps_last_valid(write_config, raw_config):
    write_config(raw_config)
    invalid = []
    store = ConfigStore(on_invalid=lambda cfg, msg: invalid.append(msg))
    first = store.get()
    assert store.get() is first  # unchanged file is not parsed again

    write_config('{ broken')
    assert store.get() is first
    assert store.get() is first
    assert len(invalid) == 1  # reported once per bad version

    raw_config['instances'][0]['traffic_limit_gib'] = 200
    write_config(raw_config)
    second = store.get()
    assert second is not first
    assert second.instances[0].traffic_limit_gib == 200


def test_store_first_load_raises(write_config):
    write_config(json.dumps({'telegram': {}}))
    with pytest.raises(ConfigError):
        ConfigStore().get()

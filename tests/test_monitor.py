import time

from conftest import HK, SH

from cdt_monitor import state
from cdt_monitor.errors import ApiError
from cdt_monitor.monitor import START_RETRY_SECONDS, STATE_FILE, run_monitor
from cdt_monitor.storage import atomic_json, read_json, state_file


def monitor_state():
    return read_json(state_file(STATE_FILE), {})


def test_over_limit_running_is_stopped(store, cloud, sent):
    cloud.traffic['cn-hongkong'] = 200.0
    run_monitor(store)
    assert cloud.power_calls == [(HK, 'StopInstance')]
    assert any('🛑 香港' in text for text in sent)


def test_over_limit_stopped_is_left_alone(store, cloud, sent):
    cloud.traffic['cn-hongkong'] = 200.0
    cloud.status[HK] = 'Stopped'
    run_monitor(store)
    assert cloud.power_calls == []


def test_under_limit_stopped_is_started_then_confirmed(store, cloud, sent):
    cloud.status[HK] = 'Stopped'
    run_monitor(store)
    assert cloud.power_calls == [(HK, 'StartInstance')]
    assert monitor_state()[HK]['start_pending'] is True

    cloud.status[HK] = 'Running'
    run_monitor(store)
    assert any('✅ 香港 已恢复运行' in text for text in sent)
    assert 'start_pending' not in monitor_state()[HK]


def test_start_failures_back_off(store, cloud, sent):
    cloud.status[HK] = 'Stopped'
    cloud.power_error = ApiError('StartInstance: OperationDenied')
    for _ in range(4):
        run_monitor(store)
    assert cloud.power_calls.count((HK, 'StartInstance')) == 3

    data = monitor_state()
    data[HK]['last_start'] = time.time() - START_RETRY_SECONDS - 1
    atomic_json(state_file(STATE_FILE), data)
    run_monitor(store)
    assert cloud.power_calls.count((HK, 'StartInstance')) == 4


def test_paused_instance_is_skipped(store, cloud, sent):
    state.set_paused(HK, True, 'test')
    cloud.traffic['cn-hongkong'] = 999.0
    cloud.status[SH] = 'Stopped'
    run_monitor(store)
    assert cloud.power_calls == [(SH, 'StartInstance')]


def test_disabled_in_config_is_skipped(write_config, raw_config, cloud, sent):
    raw_config['instances'][0]['enabled'] = False
    write_config(raw_config)
    from cdt_monitor.config import ConfigStore
    cloud.traffic['cn-hongkong'] = 999.0
    run_monitor(ConfigStore())
    assert cloud.power_calls == []


def test_missing_region_never_powers(store, cloud, sent):
    cloud.traffic = {'cn-shanghai': 1.0}
    cloud.status[HK] = 'Stopped'
    run_monitor(store)
    assert all(call[0] != HK for call in cloud.power_calls)
    assert monitor_state()[HK]['check_failures'] == 1


def test_repeated_failures_alert_once_then_recover(store, cloud, sent):
    cloud.traffic_error = ApiError('ListCdtInternetTraffic: Throttling')
    for _ in range(4):
        run_monitor(store)
    alerts = [text for text in sent if text.startswith('🚨 香港')]
    assert len(alerts) == 1  # cooldown suppresses the 4th
    assert 'Throttling' in alerts[0]

    cloud.traffic_error = None
    run_monitor(store)
    assert any('✅ 监控恢复：香港' in text for text in sent)
    assert monitor_state()[HK]['check_failures'] == 0


def test_removed_instances_are_pruned(store, cloud, sent):
    atomic_json(state_file(STATE_FILE), {'i-gone': {'check_failures': 2}})
    run_monitor(store)
    assert 'i-gone' not in monitor_state()

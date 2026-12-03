import pytest
from conftest import HK

from cdt_monitor import state
from cdt_monitor.config import ConfigStore
from cdt_monitor.control import execute_control
from cdt_monitor.errors import UserError


def test_stop_pauses_in_state_without_touching_config(store, cloud, env):
    config_file = env / 'config' / 'config.json'
    before = config_file.read_bytes()
    execute_control(store.get().get(HK), 'stop', 'tg:42')
    assert cloud.power_calls == [(HK, 'StopInstance')]
    assert state.is_paused(HK) is True
    assert state.load()[HK]['by'] == 'tg:42'
    assert config_file.read_bytes() == before


def test_resume_clears_pause(store, cloud):
    inst = store.get().get(HK)
    execute_control(inst, 'pause', 'test')
    execute_control(inst, 'resume', 'test')
    assert state.is_paused(HK) is False
    assert cloud.power_calls == []


def test_start_refused_over_limit(store, cloud):
    cloud.traffic['cn-hongkong'] = 500.0
    cloud.status[HK] = 'Stopped'
    with pytest.raises(UserError, match='阈值'):
        execute_control(store.get().get(HK), 'start_instance', 'test')
    assert cloud.power_calls == []


def test_start_under_limit_starts_and_unpauses(store, cloud):
    state.set_paused(HK, True, 'test')
    cloud.status[HK] = 'Stopped'
    execute_control(store.get().get(HK), 'start_instance', 'test')
    assert cloud.power_calls == [(HK, 'StartInstance')]
    assert state.is_paused(HK) is False


def test_disabled_instance_cannot_be_resumed(write_config, raw_config, cloud):
    raw_config['instances'][0]['enabled'] = False
    write_config(raw_config)
    inst = ConfigStore().get().get(HK)
    for action in ('resume', 'start_instance'):
        with pytest.raises(UserError, match='enabled=false'):
            execute_control(inst, action, 'test')
    execute_control(inst, 'reboot', 'test')
    assert cloud.power_calls == [(HK, 'RebootInstance')]

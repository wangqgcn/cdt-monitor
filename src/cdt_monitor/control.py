"""Control actions shared by Telegram confirmations and daily timers.

Callers must hold actions.lock.
"""
from __future__ import annotations

from . import aliyun, state
from .errors import UserError

DESCRIPTIONS = {
    'stop': '暂停自动监控并提交关机',
    'start_instance': '检查地域流量后开机并恢复监控',
    'reboot': '提交重启',
    'pause': '暂停自动监控',
    'resume': '恢复自动监控，之后可能按阈值自动开机或止损关机',
}


def require_enabled(inst) -> None:
    if not inst.enabled:
        raise UserError(f'{inst.label} 在 config.json 中 enabled=false，请先修改配置文件')


def execute_control(inst, action: str, actor: str) -> None:
    if action not in DESCRIPTIONS:
        raise UserError('不支持的操作')
    if action in ('stop', 'pause'):
        # Pause first so the next patrol cannot start the instance again.
        state.set_paused(inst.instance_id, True, actor)
        if action == 'stop':
            info = aliyun.describe_instance(inst)
            if info is None:
                raise UserError('实例不存在或不可见；自动监控已暂停')
            status = info.get('Status')
            if status == 'Running':
                aliyun.power(inst, 'StopInstance')
            elif status not in ('Stopped', 'Stopping'):
                raise UserError('当前状态暂不允许关机；自动监控已暂停，请稍后重试')
    elif action == 'start_instance':
        require_enabled(inst)
        total = aliyun.traffic_for(inst, aliyun.traffic_by_region(inst.account))
        if total >= float(inst.traffic_limit_gib):
            raise UserError('地域流量已达到阈值，拒绝开机')
        info = aliyun.describe_instance(inst)
        if info is None:
            raise UserError('实例不存在或不可见')
        status = info.get('Status')
        if status == 'Stopped':
            aliyun.power(inst, 'StartInstance')
        elif status not in ('Running', 'Starting'):
            raise UserError('实例状态暂不允许启动')
        state.set_paused(inst.instance_id, False, actor)
    elif action == 'resume':
        require_enabled(inst)
        state.set_paused(inst.instance_id, False, actor)
    elif action == 'reboot':
        aliyun.power(inst, 'RebootInstance')

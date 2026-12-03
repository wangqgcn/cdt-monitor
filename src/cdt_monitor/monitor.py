"""Traffic patrol: stop instances over the threshold, start stopped ones that are under it."""
from __future__ import annotations

import logging
import time

from . import aliyun, lifecycle, notifier, state
from .errors import ApiError, safe_error
from .storage import atomic_json, locked, read_json, state_file

LOG = logging.getLogger(__name__)
STATE_FILE = 'monitor.json'
START_FAILURE_LIMIT = 3          # after this many failed starts ...
START_RETRY_SECONDS = 1800       # ... retry only every 30 minutes
FAILURE_ALERT_THRESHOLD = 3      # consecutive failed checks before alerting


def monitor_one(cfg, inst, entry: dict, cache: dict) -> None:
    account = inst.account
    totals = aliyun.cached(cache, ('traffic', account.access_key_id),
                           lambda: aliyun.traffic_by_region(account))
    total = aliyun.traffic_for(inst, totals)
    info = aliyun.describe_instance(inst)
    if info is None:
        raise ApiError('实例不存在或不可见，无法恢复已删除实例')
    status = info.get('Status')
    limit = float(inst.traffic_limit_gib)

    if total >= limit:
        if status == 'Running':
            aliyun.power(inst, 'StopInstance')
            LOG.warning('[%s] %.2f >= %.2f GiB，已提交停止请求', inst.label, total, limit)
            notifier.alert(cfg, entry, 'over_notice',
                           f'🛑 {inst.label}：地域流量 {total:.2f}/{limit:g} GiB，已提交停止请求。', 86400)
        else:
            LOG.info('[%s] 超过阈值（%.2f/%.2f GiB），状态 %s，不开机', inst.label, total, limit, status)
        return

    if status == 'Running':
        if entry.pop('start_pending', False):
            notifier.notify(cfg, f'✅ {inst.label} 已恢复运行')
        entry['start_failures'] = 0
        LOG.info('[%s] 流量安全（%.2f/%.2f GiB），实例运行中', inst.label, total, limit)
    elif status == 'Stopped':
        failures = entry.get('start_failures', 0)
        if failures >= START_FAILURE_LIMIT and time.time() - entry.get('last_start', 0) < START_RETRY_SECONDS:
            LOG.info('[%s] 启动失败冷却中', inst.label)
            return
        entry['last_start'] = time.time()
        entry['start_failures'] = failures + 1
        try:
            aliyun.power(inst, 'StartInstance')
            entry['start_pending'] = True
            LOG.info('[%s] 已提交启动请求，下一轮确认状态', inst.label)
            notifier.alert(cfg, entry, 'start_notice',
                           f'▶️ {inst.label}：已提交启动请求；地域流量 {total:.2f} GiB。')
        except ApiError as error:
            LOG.warning('[%s] 启动失败：%s', inst.label, error)
            notifier.alert(cfg, entry, 'start_error_notice',
                           f'⚠️ {inst.label} 启动失败：{error}。连续尝试 {START_FAILURE_LIMIT} 次后每 30 分钟重试。')
    else:
        LOG.info('[%s] 状态 %s，本轮不干预', inst.label, status)


def run_monitor(store) -> None:
    with locked('monitor.lock') as acquired:
        if not acquired:
            LOG.info('上一轮巡检仍在执行，跳过本轮')
            return
        path = state_file(STATE_FILE)
        data = read_json(path, {})
        if not isinstance(data, dict):
            LOG.warning('%s 格式错误，已重置', STATE_FILE)
            data = {}
        cache = {}
        for instance_id in [i.instance_id for i in store.get().instances]:
            if lifecycle.stopping.is_set():
                break
            # Shared with the bot and timers: a stale patrol never undoes a manual pause/stop.
            with locked('actions.lock') as acquired:
                if not acquired:
                    LOG.info('控制操作进行中，跳过本轮剩余实例')
                    break
                cfg = store.get()
                inst = cfg.get(instance_id)
                if inst is None:
                    continue
                entry = data.setdefault(instance_id, {})
                try:
                    if state.effective_paused(inst):
                        LOG.info('[%s] %s', inst.label, '已在配置中停用' if not inst.enabled else '监控已暂停')
                        continue
                    monitor_one(cfg, inst, entry, cache)
                except Exception as error:
                    message = safe_error(error)
                    entry['check_failures'] = entry.get('check_failures', 0) + 1
                    LOG.error('[%s] 巡检失败：%s', inst.label, message)
                    if entry['check_failures'] >= FAILURE_ALERT_THRESHOLD:
                        entry['blind'] = True
                        notifier.alert(cfg, entry, 'error_notice',
                                       f'🚨 {inst.label}：连续 {entry["check_failures"]} 次巡检失败：{message}。'
                                       '本轮未执行流量止损，请人工核对。')
                else:
                    entry['check_failures'] = 0
                    if entry.pop('blind', False):
                        notifier.notify(cfg, f'✅ 监控恢复：{inst.label}，流量及状态已成功查询。')
                    entry.pop('error_notice', None)
                atomic_json(path, data)
        known = {i.instance_id for i in store.get().instances}
        stale = [key for key in data if key not in known]
        if stale:
            for key in stale:
                del data[key]
            atomic_json(path, data)

"""Instance status text and the daily report."""
from __future__ import annotations

import datetime as dt
import decimal
import logging

from . import aliyun, notifier, state
from .errors import ApiError, UserError
from .storage import atomic_json, locked, read_json, state_file

LOG = logging.getLogger(__name__)
STATE_FILE = 'report.json'
REPORT_WINDOW = dt.timedelta(minutes=11)   # report_time .. report_time + 10 min
MAX_ATTEMPTS = 3


def status_text(cfg, inst, cache: dict) -> str:
    now = cfg.settings.now()
    lines = ['👤 ' + inst.label, '⏱ ' + now.strftime('%Y-%m-%d %H:%M:%S')]
    if not inst.enabled:
        lines.append('⛔ config.json 中已停用自动监控（enabled=false）')
    else:
        try:
            if state.is_paused(inst.instance_id):
                lines.append('⏸ 自动监控已暂停')
        except Exception:
            lines.append('⚠️ 暂停状态读取失败')
    account = inst.account
    try:
        info = aliyun.describe_instance(inst)
        if info is None:
            lines.append('🖥 实例不存在或无权限查看')
        else:
            ip = (info.get('EipAddress') or {}).get('IpAddress')
            if not ip:
                ip = next(iter((info.get('PublicIpAddress') or {}).get('IpAddress') or []), '无公网 IP')
            spec = f'{info.get("Cpu", "?")}C{float(info.get("Memory", 0)) / 1024:g}G'
            lines.extend([f'🖥 {info.get("Status")} ({spec})', f'🌐 IP: {ip}'])
    except Exception:
        lines.append('🖥 状态查询失败')
    try:
        totals = aliyun.cached(cache, ('traffic', account.access_key_id),
                               lambda: aliyun.traffic_by_region(account))
        amount = aliyun.traffic_for(inst, totals)
        limit = float(inst.traffic_limit_gib)
        lines.append(f'📉 地域流量: {amount:.2f} GiB ({amount / limit * 100:.1f}%) / 阈值 {limit:g} GiB')
    except Exception:
        lines.append('📉 地域流量: 查询失败或暂无明细')
    key = (account.access_key_id, account.bill_endpoint)
    cycle = now.strftime('%Y-%m')
    try:
        items = aliyun.cached(cache, ('bills', cycle) + key, lambda: aliyun.instance_bills(account, cycle))
        items = [i for i in items if i.get('InstanceID') == inst.instance_id and i.get('ProductCode') == 'ecs']
        lines.append('💰 ECS 当月账单（税前）: ' + aliyun.money_text(aliyun.sum_money(items), account.currency))
    except Exception:
        lines.append('💰 ECS 账单: 查询失败')
    try:
        data = aliyun.cached(cache, ('balance',) + key, lambda: aliyun.bill_api(account, 'QueryAccountBalance'))
        value = decimal.Decimal(str(data['AvailableAmount']).replace(',', ''))
        if not value.is_finite():
            raise ValueError
        lines.append(f'💳 账号余额: {value:.2f} {data.get("Currency") or account.currency}')
    except Exception:
        lines.append('💳 账号余额: 查询失败')
    return '\n'.join(lines)


def build_report(cfg) -> str:
    now = cfg.settings.now()
    cycle = now.strftime('%Y-%m')
    cache = {}
    parts = ['📊 阿里云 CDT 每日汇报\n📅 ' + now.strftime('%Y-%m-%d')]
    accounts = {}
    for inst in cfg.instances:
        parts.append(status_text(cfg, inst, cache))
        accounts.setdefault((inst.account.access_key_id, inst.account.bill_endpoint), inst.account)
    # The same Alibaba account configured with different AccessKeys cannot be deduplicated.
    for account in accounts.values():
        try:
            data = aliyun.bill_api(account, 'QueryBillOverview', {'BillingCycle': cycle})
            text = aliyun.money_text(aliyun.sum_money(aliyun.items_of(data)), account.currency)
        except Exception:
            text = '查询失败'
        parts.append(f'💰 账号 {account.key} 当月总账单（税前）: {text}')
    LOG.info('已生成日报：实例 %d 个，账号凭据 %d 组', len(cfg.instances), len(accounts))
    return '\n\n'.join(parts)


def send_report(store) -> None:
    with locked('report-run.lock') as acquired:
        if not acquired:
            raise UserError('另一日报任务正在执行')
        cfg = store.get()
        if not notifier.notify(cfg, build_report(cfg)):
            raise ApiError('日报所有通知渠道发送失败')


def report_window_day(report_time: str, current: dt.datetime):
    """Date (YYYY-MM-DD) of the report window containing current, or None outside any window."""
    hour, minute = map(int, report_time.split(':'))
    today = current.replace(hour=hour, minute=minute, second=0, microsecond=0)
    for start in (today, today - dt.timedelta(days=1)):
        if start <= current < start + REPORT_WINDOW:
            return start.strftime('%Y-%m-%d')
    return None


def scheduled_report(store, current: dt.datetime = None) -> None:
    """Called every minute: send once per day inside the window, at most MAX_ATTEMPTS tries."""
    cfg = store.get()
    current = current or cfg.settings.now()
    day = report_window_day(cfg.settings.report_time, current)
    if day is None:
        return
    with locked('report-schedule.lock') as acquired:
        if not acquired:
            return
        path = state_file(STATE_FILE)
        data = read_json(path, {})
        if not isinstance(data, dict) or data.get('day') != day or type(data.get('attempts')) is not int:
            data = dict(day=day, attempts=0, sent=False)
        if data.get('sent') or data['attempts'] >= MAX_ATTEMPTS:
            return
        data['attempts'] += 1
        atomic_json(path, data)
        send_report(store)
        data['sent'] = True
        atomic_json(path, data)

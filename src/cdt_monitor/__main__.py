"""Command line entry point: `cdt-monitor <command>` or `python -m cdt_monitor <command>`."""
from __future__ import annotations

import argparse
import datetime as dt
import logging
import sys
import threading
from zoneinfo import ZoneInfo

from . import __version__, scheduler, state, timers
from .config import ConfigStore
from .errors import safe_error
from .monitor import STATE_FILE as MONITOR_STATE, run_monitor
from .report import send_report
from .storage import ensure_data_dirs, read_json, state_file
from .timers import run_due_timers

LOG = logging.getLogger('cdt_monitor')

COMMANDS = {
    'run': '常驻运行：调度巡检、定时计划、日报，并运行 Telegram Bot（容器默认命令）',
    'check': '离线校验 config.json 与状态文件，不调用云 API、不发送通知',
    'monitor': '立即执行一次巡检（可能触发开机或超流量关机）',
    'report': '立即发送一次日报（不受每日发送标记限制）',
    'timers': '立即执行已到期的定时计划',
    'health': '容器健康检查',
}


class TZFormatter(logging.Formatter):
    """Timestamps in settings.timezone, independent of the container's TZ / tzdata package."""

    tz = ZoneInfo('Asia/Shanghai')

    def formatTime(self, record, datefmt=None):
        return dt.datetime.fromtimestamp(record.created, self.tz).strftime(datefmt or '%Y-%m-%d %H:%M:%S')


_FORMATTER = TZFormatter('%(asctime)s %(levelname)s [%(threadName)s] %(message)s')


def setup_logging() -> None:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(_FORMATTER)
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(logging.INFO)
    # Their DEBUG output contains request URLs with the bot token or API signatures.
    for name in ('urllib3', 'requests'):
        logging.getLogger(name).setLevel(logging.WARNING)


def apply_settings(cfg) -> None:
    logging.getLogger().setLevel(cfg.settings.log_level)
    _FORMATTER.tz = cfg.settings.tz


def check(store) -> int:
    cfg = store.get()
    apply_settings(cfg)
    ensure_data_dirs()
    pauses = state.load()
    plan = timers.load_timers()
    if not isinstance(read_json(state_file(MONITOR_STATE), {}), dict):
        print(f'警告：{MONITOR_STATE} 格式错误，下次巡检会重置')
    print(f'配置检查通过：{len(cfg.accounts)} 个账号，{len(cfg.instances)} 个实例，{len(plan)} 条定时计划；未调用云 API。')
    for inst in cfg.instances:
        flag = '配置停用' if not inst.enabled else ('已暂停' if pauses.get(inst.instance_id, {}).get('paused') else '监控中')
        print(f'  - {inst.name}  {inst.instance_id}  {inst.region}  账号={inst.account.key}'
              f'（{inst.account.site}）  阈值={inst.traffic_limit_gib:g} GiB  {flag}')
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog='cdt-monitor', description='阿里云 ECS + CDT 流量监控与 Telegram Bot')
    parser.add_argument('--version', action='version', version=f'%(prog)s {__version__}')
    sub = parser.add_subparsers(dest='command', metavar='command')
    for name, text in COMMANDS.items():
        sub.add_parser(name, help=text, description=text)
    args = parser.parse_args(argv)
    command = args.command or 'run'

    if command == 'health':
        return scheduler.health()

    setup_logging()
    threading.current_thread().name = command
    try:
        if command == 'run':
            return scheduler.run(ConfigStore(on_invalid=scheduler.notify_invalid_config), apply_settings)
        store = ConfigStore()
        if command == 'check':
            return check(store)
        apply_settings(store.get())
        scheduler.check_data_dir()
        {'monitor': run_monitor, 'report': send_report, 'timers': run_due_timers}[command](store)
        return 0
    except Exception as error:
        LOG.error('执行失败：%s', safe_error(error))
        return 1


if __name__ == '__main__':
    sys.exit(main())

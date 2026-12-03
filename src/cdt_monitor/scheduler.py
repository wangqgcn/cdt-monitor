"""`cdt-monitor run`: in-process scheduler replacing cron + systemd/OpenRC.

Threads:
  scheduler (main)  fires jobs, writes its heartbeat, handles SIGTERM/SIGINT
  bot               Telegram long polling
  monitor           every settings.monitor_interval_seconds
  timers / report   every wall-clock minute
A job whose previous run is still going is skipped, like the old cron entries guarded by locks.
"""
from __future__ import annotations

import logging
import math
import shutil
import signal
import threading
import time

from . import __version__, bot, lifecycle, notifier
from .errors import UserError, safe_error
from .monitor import run_monitor
from .report import scheduled_report
from .storage import data_dir, ensure_data_dirs, heartbeat, run_dir, state_file
from .timers import run_due_timers

LOG = logging.getLogger(__name__)
FIRST_MONITOR_DELAY = 10
SHUTDOWN_TIMEOUT = 110          # docker compose stop_grace_period is 120 s
HEALTH_MAX_AGE = 300
HEARTBEATS = ('scheduler', 'bot')


class Job:
    def __init__(self, name: str, fn):
        self.name = name
        self.fn = fn
        self.thread = None

    def trigger(self) -> None:
        if self.thread is not None and self.thread.is_alive():
            LOG.info('%s 上一轮仍在执行，跳过', self.name)
            return
        self.thread = threading.Thread(target=self._run, name=self.name, daemon=True)
        self.thread.start()

    def _run(self) -> None:
        try:
            self.fn()
        except Exception as error:
            LOG.error('%s 执行失败：%s', self.name, safe_error(error))


def check_data_dir() -> None:
    try:
        ensure_data_dirs()
        probe = state_file('.write-test')
        probe.write_text('ok')
        probe.unlink()
    except OSError as error:
        raise UserError(f'数据目录 {data_dir()} 不可写（{error.strerror or type(error).__name__}）。'
                        '容器默认以 uid 1000 运行，请在宿主机执行 chown -R 1000:1000 data') from None


def notify_invalid_config(cfg, message: str) -> None:
    notifier.notify(cfg, f'⚠️ config.json 修改后校验失败，继续使用上一份有效配置：{message}')


def run(store, apply_settings) -> int:
    threading.current_thread().name = 'scheduler'
    check_data_dir()
    cfg = store.get()
    apply_settings(cfg)
    shutil.rmtree(run_dir(), ignore_errors=True)  # stale heartbeats from a previous run

    def on_signal(signum, _frame):
        LOG.info('收到信号 %s，准备停止', signal.Signals(signum).name)
        lifecycle.stopping.set()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    LOG.info('cdt-monitor %s 启动：%d 个账号，%d 个实例，巡检间隔 %ds，日报 %s（%s）',
             __version__, len(cfg.accounts), len(cfg.instances), cfg.settings.monitor_interval_seconds,
             cfg.settings.report_time, cfg.settings.timezone)
    bot_thread = threading.Thread(target=bot.poll_forever, args=(store,), name='bot', daemon=True)
    bot_thread.start()
    jobs = [Job('monitor', lambda: run_monitor(store)),
            Job('timers', lambda: run_due_timers(store)),
            Job('report', lambda: scheduled_report(store))]
    monitor_job, timers_job, report_job = jobs

    next_monitor = time.monotonic() + FIRST_MONITOR_DELAY
    next_minute = math.floor(time.time() / 60) * 60 + 60
    while not lifecycle.stopping.is_set():
        heartbeat('scheduler')
        cfg = store.get()
        apply_settings(cfg)
        if time.monotonic() >= next_monitor:
            monitor_job.trigger()
            next_monitor = time.monotonic() + cfg.settings.monitor_interval_seconds
        wall = time.time()
        if wall >= next_minute:
            timers_job.trigger()
            report_job.trigger()
            next_minute = math.floor(wall / 60) * 60 + 60
        lifecycle.stopping.wait(1)

    LOG.info('等待进行中的任务结束（最多 %ds）', SHUTDOWN_TIMEOUT)
    deadline = time.monotonic() + SHUTDOWN_TIMEOUT
    threads = [job.thread for job in jobs if job.thread is not None] + [bot_thread]
    for thread in threads:
        thread.join(max(0.0, deadline - time.monotonic()))
    unfinished = [t.name for t in threads if t.is_alive()]
    if unfinished:
        LOG.warning('以下任务未在宽限期内结束：%s；已提交给云端的异步操作不会撤回', ', '.join(unfinished))
        return 1
    LOG.info('已停止')
    return 0


def health() -> int:
    current = time.time()
    problems = []
    for name in HEARTBEATS:
        path = run_dir() / f'heartbeat-{name}'
        try:
            age = current - path.stat().st_mtime
        except FileNotFoundError:
            problems.append(f'{name} 无心跳')
            continue
        if age > HEALTH_MAX_AGE:
            problems.append(f'{name} {int(age)}s 未更新')
    if problems:
        print('unhealthy: ' + '; '.join(problems))
        return 1
    print('ok')
    return 0

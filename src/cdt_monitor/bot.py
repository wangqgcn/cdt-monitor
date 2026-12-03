"""Telegram bot: long polling, admin-only commands, two-step confirmation for every control."""
from __future__ import annotations

import datetime as dt
import logging
import secrets
import time

from . import control, lifecycle, notifier, report, state, timers
from .errors import ApiError, UserError, safe_error
from .storage import atomic_json, heartbeat, locked, read_json, state_file

LOG = logging.getLogger(__name__)
CONFIRM_TTL = 120
MAX_MESSAGE_AGE = 120
POLL_TIMEOUT = 25
RESTART_DELAY = 30
CURSOR_FILE = 'bot_cursor.json'
CONTROL_COMMANDS = ('start_instance', 'stop', 'reboot', 'pause', 'resume')

HELP = '''/menu 选择实例及操作
/list 查看实例列表
/status [实例ID或唯一备注] 查询状态和账单
/start_instance <实例ID或备注> 开机并恢复监控（仍检查流量阈值）
/stop <实例ID或备注> 暂停自动监控并关机
/reboot <实例ID或备注> 重启
/pause <实例ID或备注> 暂停自动监控
/resume <实例ID或备注> 恢复自动监控
/timers [实例ID或备注] 查看每天重复的计划
/timer_add <实例ID或备注> start|stop HH:MM 添加每日计划
/timer_del <计划ID> 删除计划
所有控制操作需要二次确认。/resume 后监控将按阈值自动开关机。'''


def confirm_keyboard(nonce: str) -> list:
    return [[{'text': '确认', 'callback_data': 'confirm|' + nonce},
             {'text': '取消', 'callback_data': 'cancel|' + nonce}]]


class Controller:
    def __init__(self, store):
        self.store = store
        self.pending = {}

    def _remember(self, item: dict) -> str:
        current = time.time()
        self.pending = {k: v for k, v in self.pending.items() if v['expires'] > current}
        nonce = secrets.token_hex(8)
        item['expires'] = current + CONFIRM_TTL
        self.pending[nonce] = item
        return nonce

    @staticmethod
    def keyboard(inst) -> list:
        iid = inst.instance_id
        return [[{'text': '刷新状态', 'callback_data': 'status|' + iid}],
                [{'text': '开机/恢复监控', 'callback_data': 'start_instance|' + iid},
                 {'text': '暂停并关机', 'callback_data': 'stop|' + iid}],
                [{'text': '重启', 'callback_data': 'reboot|' + iid}],
                [{'text': '暂停监控', 'callback_data': 'pause|' + iid},
                 {'text': '恢复监控', 'callback_data': 'resume|' + iid}],
                [{'text': '定时计划', 'callback_data': 'timers|' + iid}]]

    @staticmethod
    def _one(cfg, identity: str):
        matches = cfg.find(identity)
        if len(matches) != 1:
            raise UserError('请提供唯一实例 ID 或备注')
        return matches[0]

    def request_control(self, cfg, actor, chat, inst, action) -> None:
        if action in ('start_instance', 'resume'):
            control.require_enabled(inst)
        nonce = self._remember(dict(actor=actor, chat=chat, iid=inst.instance_id, action=action))
        notifier.send(cfg, f'确认对 {inst.label} 执行：{control.DESCRIPTIONS[action]}？（2分钟内有效）',
                      chat, confirm_keyboard(nonce))

    def apply(self, actor, chat, nonce: str) -> None:
        cfg = self.store.get()
        item = self.pending.get(nonce)
        if not item or item['actor'] != actor or item['chat'] != chat or item['expires'] < time.time():
            notifier.send(cfg, '确认已过期或不属于当前用户，请重新操作。', chat)
            return
        with locked('actions.lock') as acquired:
            if not acquired:
                notifier.send(cfg, '巡检或定时计划正在执行，请稍后再次点击确认。', chat)
                return
            self.pending.pop(nonce, None)
            cfg = self.store.get()
            if actor not in cfg.admin_users:
                return
            action = item['action']
            if action == 'timer_del':
                timers.delete_timer(item['timer_id'])
                notifier.send(cfg, '已删除计划；实例当前状态及暂停设置保持不变。', chat)
                return
            inst = cfg.get(item['iid'])
            if inst is None:
                raise UserError('实例已从配置移除')
            if action == 'timer_add':
                timer_id = timers.add_timer(cfg, inst, item['timer_action'], item['at'], f'tg:{actor}')
                notifier.send(cfg, f'已添加计划 {timer_id}：每天 {item["at"]}（{cfg.settings.timezone}）'
                                   f'{timers.TIMER_ACTIONS[item["timer_action"]]}。', chat)
                return
            control.execute_control(inst, action, f'tg:{actor}')
            notifier.send(cfg, '操作已处理。开关机/重启为异步请求，请刷新状态确认。', chat)

    def cancel(self, cfg, actor, chat, nonce: str) -> None:
        item = self.pending.get(nonce)
        if item and item['actor'] == actor and item['chat'] == chat:
            self.pending.pop(nonce, None)
        notifier.send(cfg, '已取消。', chat)

    def timer_command(self, cfg, actor, chat, command: str, arg: str) -> None:
        if command == 'timers':
            items = timers.load_timers()
            if arg:
                inst = self._one(cfg, arg)
                items = [t for t in items if t['iid'] == inst.instance_id]
            tz = cfg.settings.tz
            lines = [f'⏰ 每日定时计划（{cfg.settings.timezone}）']
            for t in items:
                inst = cfg.get(t['iid'])
                name = inst.label if inst else t['iid']
                due = dt.datetime.fromtimestamp(t['next_due'], tz).strftime('%m-%d %H:%M')
                lines.append(f'{t["id"]} | {name} | 每天 {t["at"]} {timers.TIMER_ACTIONS[t["action"]]} | 下次 {due}')
            if not items:
                lines.append('暂无计划')
            lines.append('添加：/timer_add 实例ID或备注 start 08:00 或 /timer_add 实例ID或备注 stop 23:00')
            lines.append('删除：/timer_del 计划ID')
            notifier.send(cfg, '\n'.join(lines), chat)
            return
        if command == 'timer_add':
            fields = arg.rsplit(None, 2)
            if len(fields) != 3 or fields[1] not in ('start', 'stop'):
                raise UserError('用法：/timer_add 实例ID或备注 start|stop HH:MM')
            identity, kind, at = fields
            timers.next_due(at, cfg.settings.tz)  # validates HH:MM
            inst = self._one(cfg, identity)
            timer_action = 'start_instance' if kind == 'start' else 'stop'
            if timer_action == 'start_instance':
                control.require_enabled(inst)
            item = dict(iid=inst.instance_id, action='timer_add', timer_action=timer_action, at=at)
            description = (f'为 {inst.label} 添加每天 {at}（{cfg.settings.timezone}）'
                           f'{timers.TIMER_ACTIONS[timer_action]}的计划')
        else:
            timer = next((t for t in timers.load_timers() if t['id'] == arg), None)
            if timer is None:
                raise UserError('未找到这个计划 ID')
            item = dict(iid=timer['iid'], action='timer_del', timer_id=timer['id'])
            description = f'删除计划 {timer["id"]}'
        item.update(actor=actor, chat=chat)
        nonce = self._remember(item)
        notifier.send(cfg, f'确认{description}？（2分钟内有效）', chat, confirm_keyboard(nonce))

    def handle(self, update: dict) -> None:
        cfg = self.store.get()
        callback = update.get('callback_query')
        message = (callback.get('message') if callback else update.get('message')) or {}
        actor = ((callback or message).get('from') or {}).get('id')
        chat = (message.get('chat') or {}).get('id')
        if callback:
            try:
                notifier.tg(cfg, 'answerCallbackQuery', {'callback_query_id': callback['id']})
            except ApiError:
                pass
        if actor not in cfg.admin_users or chat is None:
            return
        try:
            self._dispatch(cfg, actor, chat, callback, message)
        except Exception as error:
            text = safe_error(error)
            LOG.warning('Bot 操作失败：%s', text)
            try:
                notifier.send(cfg, f'操作未完成：{text}。若操作是暂停并关机，暂停设置可能已经保存，请刷新核对。', chat)
            except ApiError as send_error:
                LOG.warning('%s', send_error)

    def _dispatch(self, cfg, actor, chat, callback, message) -> None:
        if callback:
            command, _, arg = (callback.get('data') or '').partition('|')
        else:
            first, _, arg = (message.get('text') or '').strip().partition(' ')
            command = first.split('@')[0].lstrip('/')
        arg = arg.strip()
        if callback and command in ('confirm', 'cancel'):
            if command == 'confirm':
                self.apply(actor, chat, arg)
            else:
                self.cancel(cfg, actor, chat, arg)
            return
        if command in ('timers', 'timer_add', 'timer_del'):
            self.timer_command(cfg, actor, chat, command, arg)
            return
        if command in ('start', 'help'):
            notifier.send(cfg, HELP, chat)
            return
        if command == 'list':
            notifier.send(cfg, '\n'.join(f'{i.label} ({i.region}) {i.instance_id}{state.status_tag(i)}'
                                         for i in cfg.instances), chat)
            return
        if command == 'menu' or (command == 'status' and not arg and len(cfg.instances) > 1):
            notifier.send(cfg, '请选择实例：', chat,
                          [[{'text': i.label, 'callback_data': 'status|' + i.instance_id}] for i in cfg.instances])
            return
        if arg:
            matches = cfg.find(arg)
        else:
            matches = list(cfg.instances) if len(cfg.instances) == 1 else []
        if len(matches) != 1:
            notifier.send(cfg, '请用 /menu 选择实例，或提供唯一实例 ID 或备注。', chat)
            return
        inst = matches[0]
        if command == 'status':
            notifier.send(cfg, report.status_text(cfg, inst, {}), chat, self.keyboard(inst))
        elif command in CONTROL_COMMANDS:
            self.request_control(cfg, actor, chat, inst, command)
        else:
            notifier.send(cfg, HELP, chat)


def _load_cursor(bot_id: str) -> int:
    data = read_json(state_file(CURSOR_FILE), {})
    if isinstance(data, dict) and data.get('bot_id') == bot_id and type(data.get('offset')) is int:
        return data['offset']
    return 0  # different bot (token changed): its update ids are unrelated


def _poll(store) -> None:
    with locked('bot.lock') as acquired:
        if not acquired:
            raise UserError('另一个 Bot 进程正在使用同一数据目录（bot.lock 被占用）')
        cfg = store.get()
        token = cfg.bot_token
        # Do not silently remove an existing webhook or consume another deployment's bot.
        if (notifier.tg(cfg, 'getWebhookInfo', {}) or {}).get('url'):
            raise UserError('该 Bot 已设置 Webhook，请先确认并移除旧部署的 Webhook')
        controller = Controller(store)
        cursor = _load_cursor(cfg.bot_id)
        LOG.info('Bot 轮询已启动')
        while not lifecycle.stopping.is_set():
            heartbeat('bot')
            cfg = store.get()
            if cfg.bot_token != token:
                LOG.info('Bot Token 已变更，重新初始化轮询')
                return
            try:
                updates = notifier.tg(cfg, 'getUpdates', {
                    'offset': cursor, 'timeout': POLL_TIMEOUT,
                    'allowed_updates': ['message', 'callback_query']})
            except ApiError as error:
                LOG.warning('Bot 轮询失败：%s', error)
                lifecycle.stopping.wait(5)
                continue
            for update in updates or []:
                if lifecycle.stopping.is_set():
                    return  # unconfirmed updates are delivered again after restart
                cursor = update['update_id'] + 1
                # Persist first: a crash never replays a power command.
                atomic_json(state_file(CURSOR_FILE), {'bot_id': cfg.bot_id, 'offset': cursor})
                callback = update.get('callback_query')
                message = update.get('message') or {}
                if not callback and time.time() - message.get('date', 0) > MAX_MESSAGE_AGE:
                    continue
                controller.handle(update)


def poll_forever(store) -> None:
    """Bot thread entry point: keeps polling until shutdown, restarting after errors."""
    while not lifecycle.stopping.is_set():
        heartbeat('bot')
        try:
            _poll(store)
        except Exception as error:
            LOG.error('Bot 轮询中断：%s；%d 秒后重试', safe_error(error), RESTART_DELAY)
            for _ in range(RESTART_DELAY):
                if lifecycle.stopping.wait(1):
                    break
                heartbeat('bot')

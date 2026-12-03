"""Telegram Bot API and Bark push notifications."""
from __future__ import annotations

import logging
import re
import time

import requests

from .errors import ApiError

LOG = logging.getLogger(__name__)
CHUNK = 3000
BARK_TITLE = '阿里云 CDT 监控'


def _safe(value, limit: int = 120) -> str:
    return re.sub(r'[\r\n]+', ' ', str(value))[:limit]


def tg(cfg, method: str, payload: dict, timeout=(5, 40)):
    """Call a Telegram Bot API method. The URL embeds the token, so exceptions are never echoed."""
    url = f'https://api.telegram.org/bot{cfg.bot_token}/{method}'
    try:
        response = requests.post(url, json=payload, timeout=timeout)
    except requests.RequestException as error:
        raise ApiError(f'Telegram {method} 请求失败（{type(error).__name__}）') from None
    try:
        data = response.json()
    except ValueError:
        raise ApiError(f'Telegram {method} 返回非 JSON（HTTP {response.status_code}）') from None
    if not isinstance(data, dict) or not data.get('ok'):
        detail = response.status_code
        if isinstance(data, dict):
            detail = f'{data.get("error_code", response.status_code)} {_safe(data.get("description", ""))}'.strip()
        raise ApiError(f'Telegram {method} 被拒绝（{detail}）')
    return data.get('result')


def send(cfg, text: str, chat=None, keyboard=None) -> None:
    """Plain-text message (no Markdown: avoids injection and escaping issues), split into chunks."""
    chat = cfg.chat_id if chat is None else chat
    for start in range(0, len(text), CHUNK):
        payload = {'chat_id': chat, 'text': text[start:start + CHUNK]}
        if keyboard and start + CHUNK >= len(text):
            payload['reply_markup'] = {'inline_keyboard': keyboard}
        tg(cfg, 'sendMessage', payload)


def notify(cfg, text: str) -> bool:
    """Send to the notification chat and Bark. True when at least one channel succeeded."""
    success = False
    try:
        send(cfg, text)
        success = True
    except ApiError as error:
        LOG.warning('%s', error)
    if cfg.bark_url:
        try:
            response = requests.post(cfg.bark_url, json={'title': BARK_TITLE, 'body': text}, timeout=(5, 15))
            response.raise_for_status()
            if response.json().get('code') != 200:
                raise ValueError('Bark rejected')
            success = True
        except Exception:
            LOG.warning('Bark 通知失败')
    return success


def alert(cfg, state: dict, key: str, text: str, cooldown: int = 3600) -> None:
    """notify() at most once per cooldown; the timestamp is kept in the caller's state dict."""
    current = time.time()
    if current - state.get(key, 0) >= cooldown and notify(cfg, text):
        state[key] = current

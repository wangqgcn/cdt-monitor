"""config.json model, validation and hot reload. The application never writes this file."""
from __future__ import annotations

import datetime as dt
import json
import logging
import math
import re
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional
from zoneinfo import ZoneInfo

from .errors import ConfigError, safe_error
from .storage import config_path

LOG = logging.getLogger(__name__)

# site -> (billing endpoint, billing API region, default currency)
SITES = {
    'international': ('business.ap-southeast-1.aliyuncs.com', 'ap-southeast-1', 'USD'),
    'china': ('business.aliyuncs.com', 'cn-hangzhou', 'CNY'),
}
LOG_LEVELS = ('DEBUG', 'INFO', 'WARNING', 'ERROR')
HHMM_RE = re.compile(r'(?:[01][0-9]|2[0-3]):[0-5][0-9]')
_TOKEN_RE = re.compile(r'[0-9]+:[A-Za-z0-9_-]+')
_INSTANCE_RE = re.compile(r'i-[A-Za-z0-9]+')
_REGION_RE = re.compile(r'[a-z][a-z0-9-]+')
_ACCOUNT_RE = re.compile(r'[A-Za-z0-9_-]+')
_ROOT = '配置文件根节点'


@dataclass(frozen=True)
class Account:
    key: str
    access_key_id: str
    access_key_secret: str = field(repr=False)
    site: str

    @property
    def bill_endpoint(self) -> str:
        return SITES[self.site][0]

    @property
    def bill_region(self) -> str:
        return SITES[self.site][1]

    @property
    def currency(self) -> str:
        return SITES[self.site][2]


@dataclass(frozen=True)
class Instance:
    name: str
    instance_id: str
    region: str
    account: Account
    traffic_limit_gib: float
    resource_group_id: str
    enabled: bool

    @property
    def label(self) -> str:
        return self.name


@dataclass(frozen=True)
class Settings:
    timezone: str = 'Asia/Shanghai'
    monitor_interval_seconds: int = 120
    report_time: str = '09:00'
    log_level: str = 'INFO'

    @property
    def tz(self) -> ZoneInfo:
        return ZoneInfo(self.timezone)

    def now(self) -> dt.datetime:
        return dt.datetime.now(self.tz)


@dataclass(frozen=True)
class Config:
    bot_token: str = field(repr=False)
    chat_id: int
    admin_users: tuple
    bark_url: str = field(repr=False)
    settings: Settings
    accounts: dict
    instances: tuple

    @property
    def bot_id(self) -> str:
        """Numeric bot id: the token part before ':' (not secret)."""
        return self.bot_token.split(':', 1)[0]

    def get(self, instance_id: str) -> Optional[Instance]:
        return next((i for i in self.instances if i.instance_id == instance_id), None)

    def find(self, identity: str) -> list:
        """Instances whose id or name equals identity."""
        identity = identity.strip()
        return [i for i in self.instances if identity in (i.instance_id, i.name)]


# ---------------------------------------------------------------- validation helpers
# Messages name the field path only and never echo secret values.

def _object(value, path: str) -> dict:
    if not isinstance(value, dict):
        raise ConfigError(f'{path} 必须是 JSON 对象')
    return value


def _require_object(parent: dict, key: str) -> dict:
    if key not in parent:
        raise ConfigError(f'缺少字段 {key}')
    return _object(parent[key], key)


def _allowed(obj: dict, path: str, keys: set) -> None:
    # Keys starting with "_" are free-form comments, since JSON has no comment syntax.
    unknown = sorted(k for k in obj if k not in keys and not k.startswith('_'))
    if unknown:
        raise ConfigError(f'{path} 含未知字段：{", ".join(unknown)}')


def _string(obj: dict, key: str, path: str, *, required: bool = True) -> str:
    where = f'{path}.{key}'
    if key not in obj:
        if required:
            raise ConfigError(f'缺少字段 {where}')
        return ''
    value = obj[key]
    if not isinstance(value, str):
        raise ConfigError(f'{where} 必须是字符串')
    value = value.strip()
    if required and not value:
        raise ConfigError(f'{where} 不能为空')
    return value


def _chat_id(telegram: dict) -> int:
    if 'chat_id' not in telegram:
        raise ConfigError('缺少字段 telegram.chat_id')
    value = telegram['chat_id']
    if type(value) is int:
        chat = value
    elif isinstance(value, str) and re.fullmatch(r'-?[0-9]+', value.strip()):
        chat = int(value)
    else:
        raise ConfigError('telegram.chat_id 必须是数字 ID（群组为负数）')
    if chat == 0:
        raise ConfigError('telegram.chat_id 不能为 0')
    return chat


def _admins(telegram: dict) -> tuple:
    value = telegram.get('admin_users')
    if not isinstance(value, list) or not value or any(type(x) is not int or x <= 0 for x in value):
        raise ConfigError('telegram.admin_users 必须是非空的正整数用户 ID 列表（不能填群组 ID）')
    return tuple(dict.fromkeys(value))


def _settings(raw) -> Settings:
    obj = _object(raw, 'settings')
    _allowed(obj, 'settings', {'timezone', 'monitor_interval_seconds', 'report_time', 'log_level'})
    defaults = Settings()
    timezone = obj.get('timezone', defaults.timezone)
    if not isinstance(timezone, str) or not timezone.strip():
        raise ConfigError('settings.timezone 必须是时区名称，例如 Asia/Shanghai')
    timezone = timezone.strip()
    try:
        ZoneInfo(timezone)
    except Exception:
        raise ConfigError(f'settings.timezone 不是有效时区：{timezone}') from None
    interval = obj.get('monitor_interval_seconds', defaults.monitor_interval_seconds)
    if type(interval) is not int or not 60 <= interval <= 86400:
        raise ConfigError('settings.monitor_interval_seconds 必须是 60 到 86400 之间的整数')
    report_time = obj.get('report_time', defaults.report_time)
    if not isinstance(report_time, str) or not HHMM_RE.fullmatch(report_time):
        raise ConfigError('settings.report_time 格式应为 HH:MM，例如 09:00')
    level = obj.get('log_level', defaults.log_level)
    if not isinstance(level, str) or level.upper() not in LOG_LEVELS:
        raise ConfigError('settings.log_level 只能是 ' + ' / '.join(LOG_LEVELS))
    return Settings(timezone, interval, report_time, level.upper())


def _accounts(obj: dict) -> dict:
    result = {}
    for key, value in obj.items():
        if key.startswith('_'):
            continue
        path = f'accounts.{key}'
        if not _ACCOUNT_RE.fullmatch(key):
            raise ConfigError(f'{path}：账号名只能包含字母、数字、_ 和 -')
        item = _object(value, path)
        _allowed(item, path, {'access_key_id', 'access_key_secret', 'site'})
        key_id = _string(item, 'access_key_id', path)
        secret = _string(item, 'access_key_secret', path)
        site = _string(item, 'site', path)
        if site not in SITES:
            raise ConfigError(f'{path}.site 只能是 international（国际站）或 china（中国站）')
        result[key] = Account(key, key_id, secret, site)
    if not result:
        raise ConfigError('accounts 至少需要配置一个阿里云账号')
    return result


def _instances(raw, accounts: dict) -> tuple:
    if not isinstance(raw, list) or not raw:
        raise ConfigError('instances 必须是非空数组')
    result, ids, names = [], set(), set()
    for index, value in enumerate(raw):
        path = f'instances[{index}]'
        item = _object(value, path)
        _allowed(item, path, {'name', 'account', 'region', 'instance_id',
                              'traffic_limit_gib', 'resource_group_id', 'enabled'})
        name = _string(item, 'name', path)
        account_key = _string(item, 'account', path)
        if account_key not in accounts:
            raise ConfigError(f'{path}.account 引用了不存在的账号：{account_key}')
        region = _string(item, 'region', path)
        if not _REGION_RE.fullmatch(region):
            raise ConfigError(f'{path}.region 格式错误，例如 cn-hongkong、cn-shanghai')
        instance_id = _string(item, 'instance_id', path)
        if not _INSTANCE_RE.fullmatch(instance_id):
            raise ConfigError(f'{path}.instance_id 格式错误，应以 i- 开头')
        if instance_id in ids:
            raise ConfigError(f'{path}.instance_id 重复：{instance_id}')
        if name in names:
            raise ConfigError(f'{path}.name 重复：{name}（Bot 通过备注定位实例，必须唯一）')
        limit = item.get('traffic_limit_gib')
        if type(limit) not in (int, float) or not math.isfinite(limit) or limit <= 0:
            raise ConfigError(f'{path}.traffic_limit_gib 必须是大于 0 的数字')
        enabled = item.get('enabled', True)
        if type(enabled) is not bool:
            raise ConfigError(f'{path}.enabled 必须是 true 或 false')
        ids.add(instance_id)
        names.add(name)
        result.append(Instance(name, instance_id, region, accounts[account_key], float(limit),
                               _string(item, 'resource_group_id', path, required=False), enabled))
    clash = ids & names
    if clash:
        raise ConfigError(f'实例备注不能与其他实例 ID 相同：{", ".join(sorted(clash))}')
    return tuple(result)


def parse(raw) -> Config:
    root = _object(raw, _ROOT)
    _allowed(root, _ROOT, {'telegram', 'bark', 'settings', 'accounts', 'instances'})
    telegram = _require_object(root, 'telegram')
    _allowed(telegram, 'telegram', {'bot_token', 'chat_id', 'admin_users'})
    token = _string(telegram, 'bot_token', 'telegram')
    if not _TOKEN_RE.fullmatch(token):
        raise ConfigError('telegram.bot_token 格式错误，应形如 123456789:AAxxxx')
    bark_url = ''
    if 'bark' in root:
        bark = _object(root['bark'], 'bark')
        _allowed(bark, 'bark', {'url'})
        bark_url = _string(bark, 'url', 'bark', required=False)
        if bark_url and not re.match(r'https?://', bark_url):
            raise ConfigError('bark.url 必须以 http:// 或 https:// 开头')
    accounts = _accounts(_require_object(root, 'accounts'))
    return Config(
        bot_token=token,
        chat_id=_chat_id(telegram),
        admin_users=_admins(telegram),
        bark_url=bark_url,
        settings=_settings(root.get('settings', {})),
        accounts=accounts,
        instances=_instances(root.get('instances'), accounts),
    )


def load(path: Path) -> Config:
    try:
        text = path.read_text(encoding='utf-8-sig')
    except FileNotFoundError:
        raise ConfigError(f'找不到配置文件 {path}，请参照 config.example.json 创建') from None
    except PermissionError:
        raise ConfigError(f'没有权限读取 {path}，请检查文件属主和权限（容器默认以 uid 1000 运行）') from None
    except UnicodeDecodeError:
        raise ConfigError(f'{path.name} 必须是 UTF-8 编码') from None
    except OSError as error:
        raise ConfigError(f'无法读取 {path}：{error.strerror or type(error).__name__}') from None
    try:
        raw = json.loads(text)
    except json.JSONDecodeError as error:
        raise ConfigError(f'{path.name} 不是有效 JSON：第 {error.lineno} 行第 {error.colno} 列，{error.msg}') from None
    return parse(raw)


_NEVER = object()


class ConfigStore:
    """Thread-safe access to config.json with hot reload.

    The file is parsed again only after it changes. An invalid edit is reported once and the
    last valid configuration stays in effect, so a typo never stops monitoring that is running.
    The very first load has nothing to fall back on and raises ConfigError instead.
    """

    def __init__(self, path: Optional[Path] = None,
                 on_invalid: Optional[Callable[[Config, str], None]] = None):
        self.path = Path(path) if path else config_path()
        self.on_invalid = on_invalid
        self._lock = threading.Lock()
        self._config: Optional[Config] = None
        self._signature = _NEVER
        self._rejected = _NEVER

    def _stat(self):
        try:
            st = self.path.stat()
        except OSError:
            return None
        return st.st_mtime_ns, st.st_size, st.st_ino

    def get(self) -> Config:
        with self._lock:
            signature = self._stat()
            if self._config is not None and signature in (self._signature, self._rejected):
                return self._config
            try:
                config = load(self.path)
            except ConfigError as error:
                if self._config is None:
                    raise
                self._rejected = signature
                LOG.error('config.json 校验失败，继续使用上一份有效配置：%s', error)
                previous, message = self._config, str(error)
            else:
                if self._config is not None:
                    LOG.info('已重新加载 config.json：%d 个账号，%d 个实例',
                             len(config.accounts), len(config.instances))
                self._config, self._signature, self._rejected = config, signature, _NEVER
                return config
        # Notify outside the lock: it does network I/O.
        if self.on_invalid:
            try:
                self.on_invalid(previous, message)
            except Exception as error:
                LOG.warning('配置错误通知失败：%s', safe_error(error))
        return previous

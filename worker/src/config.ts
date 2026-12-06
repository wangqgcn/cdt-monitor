/**
 * config.json model and validation. The file is uploaded as the CONFIG secret
 * (`npm run push-config -- config.json`); the Worker never writes it.
 * Messages name the field path only and never echo secret values.
 */
import { ConfigError } from './errors.ts';
import { HHMM_RE, isValidTimeZone } from './time.ts';

/** site -> billing endpoint, billing API region, default currency */
export const SITES = {
  international: { billEndpoint: 'business.ap-southeast-1.aliyuncs.com', billRegion: 'ap-southeast-1', currency: 'USD' },
  china: { billEndpoint: 'business.aliyuncs.com', billRegion: 'cn-hangzhou', currency: 'CNY' },
} as const;
export type Site = keyof typeof SITES;

export const LOG_LEVELS = ['DEBUG', 'INFO', 'WARNING', 'ERROR'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const TOKEN_RE = /^[0-9]+:[A-Za-z0-9_-]+$/;
const INSTANCE_RE = /^i-[A-Za-z0-9]+$/;
const REGION_RE = /^[a-z][a-z0-9-]+$/;
const ACCOUNT_RE = /^[A-Za-z0-9_-]+$/;
const ROOT = '配置文件根节点';

export interface Account {
  key: string;
  accessKeyId: string;
  accessKeySecret: string;
  site: Site;
  billEndpoint: string;
  billRegion: string;
  currency: string;
}

export interface Instance {
  name: string;
  instanceId: string;
  region: string;
  account: Account;
  trafficLimitGib: number;
  resourceGroupId: string;
  enabled: boolean;
}

export interface Settings {
  timezone: string;
  monitorIntervalSeconds: number;
  reportTime: string;
  logLevel: LogLevel;
}

export interface Config {
  botToken: string;
  chatId: number;
  adminUsers: number[];
  barkUrl: string;
  settings: Settings;
  accounts: Map<string, Account>;
  instances: Instance[];
}

export const DEFAULT_SETTINGS: Settings = {
  timezone: 'Asia/Shanghai',
  monitorIntervalSeconds: 120,
  reportTime: '09:00',
  logLevel: 'INFO',
};

export function getInstance(cfg: Config, instanceId: string): Instance | undefined {
  return cfg.instances.find((i) => i.instanceId === instanceId);
}

/** Instances whose id or name equals identity. */
export function findInstances(cfg: Config, identity: string): Instance[] {
  const key = identity.trim();
  return cfg.instances.filter((i) => i.instanceId === key || i.name === key);
}

// ---------------------------------------------------------------- validation helpers

type Obj = Record<string, unknown>;

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(value: unknown, path: string): Obj {
  if (!isObject(value)) throw new ConfigError(`${path} 必须是 JSON 对象`);
  return value;
}

function requireObject(parent: Obj, key: string): Obj {
  if (!(key in parent)) throw new ConfigError(`缺少字段 ${key}`);
  return object(parent[key], key);
}

/** Keys starting with "_" are free-form comments, since JSON has no comment syntax. */
function allowed(obj: Obj, path: string, keys: string[]): void {
  const unknown = Object.keys(obj).filter((k) => !keys.includes(k) && !k.startsWith('_')).sort();
  if (unknown.length) throw new ConfigError(`${path} 含未知字段：${unknown.join(', ')}`);
}

function string(obj: Obj, key: string, path: string, required = true): string {
  const where = `${path}.${key}`;
  if (!(key in obj)) {
    if (required) throw new ConfigError(`缺少字段 ${where}`);
    return '';
  }
  const value = obj[key];
  if (typeof value !== 'string') throw new ConfigError(`${where} 必须是字符串`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new ConfigError(`${where} 不能为空`);
  return trimmed;
}

function chatId(telegram: Obj): number {
  if (!('chat_id' in telegram)) throw new ConfigError('缺少字段 telegram.chat_id');
  const value = telegram.chat_id;
  let chat: number;
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    chat = value;
  } else if (typeof value === 'string' && /^-?[0-9]+$/.test(value.trim()) && Number.isSafeInteger(Number(value))) {
    chat = Number(value);
  } else {
    throw new ConfigError('telegram.chat_id 必须是数字 ID（群组为负数）');
  }
  if (chat === 0) throw new ConfigError('telegram.chat_id 不能为 0');
  return chat;
}

function admins(telegram: Obj): number[] {
  const value = telegram.admin_users;
  if (!Array.isArray(value) || !value.length
      || value.some((x) => typeof x !== 'number' || !Number.isSafeInteger(x) || x <= 0)) {
    throw new ConfigError('telegram.admin_users 必须是非空的正整数用户 ID 列表（不能填群组 ID）');
  }
  return [...new Set(value as number[])];
}

function settings(raw: unknown): Settings {
  const obj = object(raw, 'settings');
  allowed(obj, 'settings', ['timezone', 'monitor_interval_seconds', 'report_time', 'log_level']);
  const timezone = obj.timezone ?? DEFAULT_SETTINGS.timezone;
  if (typeof timezone !== 'string' || !timezone.trim()) {
    throw new ConfigError('settings.timezone 必须是时区名称，例如 Asia/Shanghai');
  }
  if (!isValidTimeZone(timezone.trim())) throw new ConfigError(`settings.timezone 不是有效时区：${timezone.trim()}`);
  const interval = obj.monitor_interval_seconds ?? DEFAULT_SETTINGS.monitorIntervalSeconds;
  if (typeof interval !== 'number' || !Number.isInteger(interval) || interval < 60 || interval > 86400) {
    throw new ConfigError('settings.monitor_interval_seconds 必须是 60 到 86400 之间的整数');
  }
  const reportTime = obj.report_time ?? DEFAULT_SETTINGS.reportTime;
  if (typeof reportTime !== 'string' || !HHMM_RE.test(reportTime)) {
    throw new ConfigError('settings.report_time 格式应为 HH:MM，例如 09:00');
  }
  const level = obj.log_level ?? DEFAULT_SETTINGS.logLevel;
  if (typeof level !== 'string' || !(LOG_LEVELS as readonly string[]).includes(level.toUpperCase())) {
    throw new ConfigError('settings.log_level 只能是 ' + LOG_LEVELS.join(' / '));
  }
  return {
    timezone: timezone.trim(),
    monitorIntervalSeconds: interval,
    reportTime,
    logLevel: level.toUpperCase() as LogLevel,
  };
}

function accounts(obj: Obj): Map<string, Account> {
  const result = new Map<string, Account>();
  for (const [key, value] of Object.entries(obj)) {
    if (key.startsWith('_')) continue;
    const path = `accounts.${key}`;
    if (!ACCOUNT_RE.test(key)) throw new ConfigError(`${path}：账号名只能包含字母、数字、_ 和 -`);
    const item = object(value, path);
    allowed(item, path, ['access_key_id', 'access_key_secret', 'site']);
    const accessKeyId = string(item, 'access_key_id', path);
    const accessKeySecret = string(item, 'access_key_secret', path);
    const site = string(item, 'site', path);
    if (!(site in SITES)) throw new ConfigError(`${path}.site 只能是 international（国际站）或 china（中国站）`);
    result.set(key, { key, accessKeyId, accessKeySecret, site: site as Site, ...SITES[site as Site] });
  }
  if (!result.size) throw new ConfigError('accounts 至少需要配置一个阿里云账号');
  return result;
}

function instances(raw: unknown, accountMap: Map<string, Account>): Instance[] {
  if (!Array.isArray(raw) || !raw.length) throw new ConfigError('instances 必须是非空数组');
  const result: Instance[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  raw.forEach((value, index) => {
    const path = `instances[${index}]`;
    const item = object(value, path);
    allowed(item, path, ['name', 'account', 'region', 'instance_id', 'traffic_limit_gib', 'resource_group_id', 'enabled']);
    const name = string(item, 'name', path);
    const accountKey = string(item, 'account', path);
    const account = accountMap.get(accountKey);
    if (!account) throw new ConfigError(`${path}.account 引用了不存在的账号：${accountKey}`);
    const region = string(item, 'region', path);
    if (!REGION_RE.test(region)) throw new ConfigError(`${path}.region 格式错误，例如 cn-hongkong、cn-shanghai`);
    const instanceId = string(item, 'instance_id', path);
    if (!INSTANCE_RE.test(instanceId)) throw new ConfigError(`${path}.instance_id 格式错误，应以 i- 开头`);
    if (ids.has(instanceId)) throw new ConfigError(`${path}.instance_id 重复：${instanceId}`);
    if (names.has(name)) throw new ConfigError(`${path}.name 重复：${name}（Bot 通过备注定位实例，必须唯一）`);
    const limit = item.traffic_limit_gib;
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
      throw new ConfigError(`${path}.traffic_limit_gib 必须是大于 0 的数字`);
    }
    const enabled = item.enabled ?? true;
    if (typeof enabled !== 'boolean') throw new ConfigError(`${path}.enabled 必须是 true 或 false`);
    ids.add(instanceId);
    names.add(name);
    result.push({
      name, instanceId, region, account, trafficLimitGib: limit,
      resourceGroupId: string(item, 'resource_group_id', path, false), enabled,
    });
  });
  const clash = [...ids].filter((id) => names.has(id)).sort();
  if (clash.length) throw new ConfigError(`实例备注不能与其他实例 ID 相同：${clash.join(', ')}`);
  return result;
}

export function parseConfig(raw: unknown): Config {
  const root = object(raw, ROOT);
  allowed(root, ROOT, ['telegram', 'bark', 'settings', 'accounts', 'instances']);
  const telegram = requireObject(root, 'telegram');
  allowed(telegram, 'telegram', ['bot_token', 'chat_id', 'admin_users']);
  const botToken = string(telegram, 'bot_token', 'telegram');
  if (!TOKEN_RE.test(botToken)) throw new ConfigError('telegram.bot_token 格式错误，应形如 123456789:AAxxxx');
  let barkUrl = '';
  if ('bark' in root) {
    const bark = object(root.bark, 'bark');
    allowed(bark, 'bark', ['url']);
    barkUrl = string(bark, 'url', 'bark', false);
    if (barkUrl && !/^https?:\/\//.test(barkUrl)) throw new ConfigError('bark.url 必须以 http:// 或 https:// 开头');
  }
  const accountMap = accounts(requireObject(root, 'accounts'));
  return {
    botToken,
    chatId: chatId(telegram),
    adminUsers: admins(telegram),
    barkUrl,
    settings: settings(root.settings ?? {}),
    accounts: accountMap,
    instances: instances(root.instances, accountMap),
  };
}

/** Parse the CONFIG secret text (config.json contents). */
export function loadConfig(text: string | undefined): Config {
  if (!text || !text.trim()) {
    throw new ConfigError('缺少 CONFIG secret，请执行 npm run push-config -- config.json');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    throw new ConfigError('CONFIG 不是有效 JSON');
  }
  return parseConfig(raw);
}

/** Numeric bot id: the token part before ':' (not secret). */
export function botId(cfg: Config): string {
  return cfg.botToken.split(':', 1)[0]!;
}

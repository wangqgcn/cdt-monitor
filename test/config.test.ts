import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { botId, findInstances, loadConfig, parseConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { sample } from './helpers.ts';

it('accepts the example config', () => {
  const cfg = loadConfig(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'config.example.json'), 'utf8'));
  expect(cfg.instances.map((i) => i.name)).toEqual(['香港', '上海']);
  expect(cfg.instances[0]!.account.billEndpoint).toBe('business.ap-southeast-1.aliyuncs.com');
  expect(cfg.instances[1]!.account.currency).toBe('CNY');
});

it('applies defaults and finds instances', () => {
  const raw = sample();
  delete raw.settings;
  delete raw.bark;
  const cfg = parseConfig(raw);
  expect(cfg.settings.timezone).toBe('Asia/Shanghai');
  expect(cfg.settings.monitorIntervalSeconds).toBe(120);
  expect(cfg.barkUrl).toBe('');
  expect(botId(cfg)).toBe('123456');
  expect(findInstances(cfg, '香港').map((i) => i.instanceId)).toEqual(['i-hk001']);
  expect(findInstances(cfg, ' i-sh001 ').map((i) => i.name)).toEqual(['上海']);
  expect(cfg.instances[0]!.enabled).toBe(true);
});

it('ignores comment keys', () => {
  const raw = sample();
  raw._note = 'hello';
  raw.instances[0]._why = 'free text';
  expect(() => parseConfig(raw)).not.toThrow();
});

it('rejects the proxy field (not supported on Workers)', () => {
  const raw = sample();
  raw.accounts.intl.proxy = 'socks5h://127.0.0.1:1080';
  expect(() => parseConfig(raw)).toThrow('accounts.intl 含未知字段：proxy');
});

it('reports a missing or broken CONFIG secret', () => {
  expect(() => loadConfig(undefined)).toThrow('缺少 CONFIG secret');
  expect(() => loadConfig('{"telegram": }')).toThrow('CONFIG 不是有效 JSON');
  expect(() => loadConfig('\uFEFF' + JSON.stringify(sample()))).not.toThrow();
});

type Raw = Record<string, any>;
const cases: [(c: Raw) => void, string][] = [
  [(c) => delete c.telegram, '缺少字段 telegram'],
  [(c) => (c.telegram.bot_token = 'bad'), 'telegram.bot_token'],
  [(c) => (c.telegram.chat_id = 0), 'telegram.chat_id'],
  [(c) => (c.telegram.chat_id = '-100abc'), 'telegram.chat_id'],
  [(c) => (c.telegram.admin_users = []), 'telegram.admin_users'],
  [(c) => (c.telegram.admin_users = [-5]), 'telegram.admin_users'],
  [(c) => (c.telegram.admin_users = [true]), 'telegram.admin_users'],
  [(c) => (c.settings.timezone = 'Mars/Base'), 'settings.timezone'],
  [(c) => (c.settings.monitor_interval_seconds = 10), 'settings.monitor_interval_seconds'],
  [(c) => (c.settings.monitor_interval_seconds = 90.5), 'settings.monitor_interval_seconds'],
  [(c) => (c.settings.report_time = '9:00'), 'settings.report_time'],
  [(c) => (c.settings.log_level = 'LOUD'), 'settings.log_level'],
  [(c) => (c.accounts = {}), 'accounts'],
  [(c) => (c.accounts.intl.site = 'usa'), 'accounts.intl.site'],
  [(c) => delete c.accounts.intl.access_key_secret, 'accounts.intl.access_key_secret'],
  [(c) => (c.instances[0].account = 'nope'), 'instances[0].account'],
  [(c) => (c.instances[0].region = 'CN_HK'), 'instances[0].region'],
  [(c) => (c.instances[0].instance_id = 'hk'), 'instances[0].instance_id'],
  [(c) => (c.instances[1].instance_id = 'i-hk001'), 'instances[1].instance_id 重复'],
  [(c) => (c.instances[1].name = '香港'), 'instances[1].name 重复'],
  [(c) => (c.instances[1].name = 'i-hk001'), '实例备注不能与其他实例 ID 相同'],
  [(c) => (c.instances[0].traffic_limit_gib = 0), 'traffic_limit_gib'],
  [(c) => (c.instances[0].traffic_limit_gib = '18'), 'traffic_limit_gib'],
  [(c) => (c.instances[0].traffic_limit_gib = true), 'traffic_limit_gib'],
  [(c) => (c.instances[0].enabled = 'false'), 'instances[0].enabled'],
  [(c) => (c.instances[0].enable = false), '未知字段：enable'],
  [(c) => (c.instances = []), 'instances'],
  [(c) => (c.bark.url = 'ftp://x'), 'bark.url'],
  [(c) => (c.accounts.intl.access_key_id = 7), 'accounts.intl.access_key_id 必须是字符串'],
];

it.each(cases)('rejects invalid config %#', (mutate, fragment) => {
  const raw = sample();
  mutate(raw);
  let message = '';
  try {
    parseConfig(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    message = (error as Error).message;
  }
  expect(message).toContain(fragment);
  expect(message).not.toMatch(/SECRET|TEST_token/);
});

/**
 * Local helper (Node >= 22.18 runs this TypeScript directly):
 *
 *   node scripts/cli.ts check config.json                 validate offline, no API calls
 *   node scripts/cli.ts push-config config.json           validate, minify, upload as the CONFIG secret
 *   node scripts/cli.ts set-webhook config.json <url>     point the bot at https://<worker>/telegram
 *   node scripts/cli.ts delete-webhook config.json        stop webhook delivery (e.g. to go back to Docker)
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseConfig, type Config } from '../src/config.ts';
import { AppError } from '../src/errors.ts';
import { telegram, webhookSecret } from '../src/notifier.ts';

/** Worker environment variables (and so secrets) are limited to 5 KB each. */
const SECRET_LIMIT = 5 * 1024;

const COMMANDS = [
  { command: 'menu', description: '选择实例及操作' },
  { command: 'list', description: '实例列表' },
  { command: 'status', description: '状态、流量、账单' },
  { command: 'start_instance', description: '检查阈值后开机并恢复监控' },
  { command: 'stop', description: '暂停监控并关机' },
  { command: 'reboot', description: '重启' },
  { command: 'pause', description: '暂停自动监控' },
  { command: 'resume', description: '恢复自动监控' },
  { command: 'timers', description: '查看定时计划' },
  { command: 'timer_add', description: '添加每日定时开关机' },
  { command: 'timer_del', description: '删除定时计划' },
  { command: 'report', description: '立即生成日报' },
  { command: 'help', description: '帮助' },
];

function fail(message: string): never {
  console.error(`错误：${message}`);
  process.exit(1);
  throw new Error('unreachable');
}

/** Drop "_comment"-style keys at every level; they are documentation only. */
function stripComments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripComments);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !key.startsWith('_'))
      .map(([key, item]) => [key, stripComments(item)]));
  }
  return value;
}

function load(file: string | undefined): { cfg: Config; minified: string } {
  if (!file) fail('请指定配置文件，例如 config.json');
  let text: string;
  try {
    text = readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch {
    fail(`无法读取 ${file}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    fail(`${file} 不是有效 JSON：${(error as Error).message}`);
  }
  try {
    const cfg = parseConfig(raw);
    const minified = JSON.stringify(stripComments(raw));
    if (Buffer.byteLength(minified) > SECRET_LIMIT) {
      fail(`去掉注释后的配置有 ${Buffer.byteLength(minified)} 字节，超过 Workers secret 的 5 KB 上限`);
    }
    return { cfg, minified };
  } catch (error) {
    if (error instanceof AppError) fail(error.message);
    throw error;
  }
}

function check(file?: string): void {
  const { cfg, minified } = load(file);
  console.log(`配置检查通过：${cfg.accounts.size} 个账号，${cfg.instances.length} 个实例，`
    + `上传大小 ${Buffer.byteLength(minified)} 字节；未调用云 API。`);
  for (const inst of cfg.instances) {
    console.log(`  - ${inst.name}  ${inst.instanceId}  ${inst.region}  账号=${inst.account.key}`
      + `（${inst.account.site}）  阈值=${inst.trafficLimitGib} GiB  ${inst.enabled ? '监控中' : '配置停用'}`);
  }
  const s = cfg.settings;
  console.log(`  巡检间隔 ${s.monitorIntervalSeconds}s，日报 ${s.reportTime}（${s.timezone}）`);
}

async function pushConfig(file?: string): Promise<void> {
  const { cfg, minified } = load(file);
  console.log(`配置检查通过：${cfg.accounts.size} 个账号，${cfg.instances.length} 个实例。正在上传为 secret CONFIG ...`);
  const child = spawn('npx', ['wrangler', 'secret', 'put', 'CONFIG'], { stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin.end(minified);
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  if (code !== 0) fail('wrangler secret put 失败');
}

async function setWebhook(file?: string, base?: string): Promise<void> {
  const { cfg } = load(file);
  if (!base || !/^https:\/\//.test(base)) fail('请提供 Worker 地址，例如 https://cdt-monitor.<你的子域>.workers.dev');
  const url = base.replace(/\/+$/, '') + '/telegram';
  await telegram(cfg.botToken, 'setWebhook', {
    url,
    secret_token: await webhookSecret(cfg.botToken),
    allowed_updates: ['message', 'callback_query'],
    // One update at a time, in order: the Worker deduplicates by increasing update_id.
    max_connections: 1,
  });
  await telegram(cfg.botToken, 'setMyCommands', { commands: COMMANDS });
  const info = (await telegram(cfg.botToken, 'getWebhookInfo', {})) as Record<string, unknown>;
  console.log(`Webhook 已设置：${info.url}（待处理 ${info.pending_update_count ?? 0} 条）`);
  if (info.last_error_message) console.log(`Telegram 最近一次投递错误：${info.last_error_message}`);
  console.log('在 Telegram 里给 Bot 发送 /status 验证。');
}

async function deleteWebhook(file?: string): Promise<void> {
  const { cfg } = load(file);
  await telegram(cfg.botToken, 'deleteWebhook', {});
  console.log('Webhook 已删除，Bot 不再把消息投递给 Worker。');
}

const [command, ...args] = process.argv.slice(2);
try {
  switch (command) {
    case 'check': check(args[0]); break;
    case 'push-config': await pushConfig(args[0]); break;
    case 'set-webhook': await setWebhook(args[0], args[1]); break;
    case 'delete-webhook': await deleteWebhook(args[0]); break;
    default:
      console.log('用法：node scripts/cli.ts check|push-config|set-webhook|delete-webhook config.json [worker-url]');
      process.exit(command ? 1 : 0);
  }
} catch (error) {
  fail(error instanceof AppError ? error.message : (error as Error).name);
}

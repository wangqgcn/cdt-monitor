/**
 * Local helper (Node >= 22.18 runs this TypeScript directly):
 *
 *   node scripts/cli.ts check config.json                 validate offline, no API calls
 *   node scripts/cli.ts push-config config.json           validate, minify, upload as the CONFIG secret
 *   node scripts/cli.ts set-webhook config.json <url>     point the bot at https://<worker>/telegram
 *   node scripts/cli.ts delete-webhook config.json        stop webhook delivery
 *
 * Everything here can also be done in the browser: Cloudflare dashboard + https://<worker>/setup.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseConfig, type Config } from '../src/config.ts';
import { AppError } from '../src/errors.ts';
import { telegram } from '../src/notifier.ts';
import { describeConfig, registerWebhook } from '../src/webhook.ts';

/** Worker environment variables (and so secrets) are limited to 5 KB each. */
const SECRET_LIMIT = 5 * 1024;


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
  const [summary, ...details] = describeConfig(cfg);
  console.log(`配置检查通过：${summary}，上传大小 ${Buffer.byteLength(minified)} 字节；未调用云 API。`);
  for (const line of details) console.log(`  ${line}`);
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
  const info = await registerWebhook(cfg.botToken, base);
  console.log(`Webhook 已设置：${info.url}（待处理 ${info.pendingUpdateCount} 条）`);
  if (info.lastErrorMessage) console.log(`Telegram 最近一次投递错误：${info.lastErrorMessage}`);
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

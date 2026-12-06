/**
 * /setup: browser-only setup after deploying from the Cloudflare dashboard.
 *
 * GET shows a form; POST takes the bot token (proof that the visitor owns the bot, sent in the
 * body so it never lands in URLs or request logs), validates the CONFIG secret and points the
 * bot's webhook at this Worker. Nothing secret is ever echoed back.
 */
import { loadConfig } from './config.ts';
import { AppError, safeError } from './errors.ts';
import { coloName, type Location } from './location.ts';
import { safeEqual } from './notifier.ts';
import { describeConfig, registerWebhook } from './webhook.ts';

export const SETUP_PATH = '/setup';
const MAX_FORM_BYTES = 4096;

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(body: string, status = 200): Response {
  return new Response(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>cdt-monitor 设置</title>
<style>
  body { font: 15px/1.6 system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; max-width: 640px; margin: 40px auto; padding: 0 16px; color: #1f2328; }
  h1 { font-size: 22px; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: 8px; font: inherit; border: 1px solid #d0d7de; border-radius: 6px; }
  button { margin-top: 12px; padding: 8px 16px; font: inherit; border: 0; border-radius: 6px; background: #1f6feb; color: #fff; cursor: pointer; }
  .ok { border-left: 4px solid #1a7f37; padding: 4px 12px; background: #f0fff4; }
  .err { border-left: 4px solid #cf222e; padding: 4px 12px; background: #fff5f5; }
  code, pre { background: #f6f8fa; border-radius: 4px; padding: 1px 4px; }
  pre { padding: 8px; white-space: pre-wrap; }
  a { color: #0969da; }
</style>
</head>
<body>
<h1>cdt-monitor 设置</h1>
${body}
</body>
</html>`, { status, headers: HEADERS });
}

const FORM = `<form method="post" action="${SETUP_PATH}">
  <p><label for="token">输入 Bot Token（与 <code>CONFIG</code> 中的 <code>telegram.bot_token</code> 相同），用来确认你是 Bot 的主人：</label></p>
  <input id="token" name="token" type="password" autocomplete="off" required>
  <button type="submit">校验配置并设置 Webhook</button>
</form>`;

const INTRO = `<p>提交后会做三件事：校验 Cloudflare 上的 <code>CONFIG</code> secret；把 Telegram Bot 的 Webhook 指向当前 Worker；注册 Bot 的命令菜单。修改配置或更换 Bot Token 后，可以再次提交。</p>`;

function error(message: string, status: number, extraHtml = ''): Response {
  return page(`<div class="err"><p>${escapeHtml(message)}</p></div>${extraHtml}${FORM}`, status);
}

async function locationHtml(locateFn?: () => Promise<Location>): Promise<string> {
  if (!locateFn) return '';
  try {
    const loc = await locateFn();
    return `<p>📍 运行位置：机房 <code>${escapeHtml(coloName(loc.colo))}</code>，当前出口 IP <code>${escapeHtml(loc.ip || '未知')}</code>`
      + `${loc.country ? `（${escapeHtml(loc.country)}）` : ''}。出口 IP 会变化，阿里云 RAM 策略中不要限制来源 IP。</p>`;
  } catch (e) {
    return `<p>📍 运行位置查询失败（${escapeHtml(safeError(e))}）。</p>`;
  }
}

/**
 * locateFn reports where the Durable Object runs; it is only called after the token check,
 * since the egress IP is not for anonymous visitors.
 */
export async function handleSetup(request: Request, configText: string | undefined,
                                  fetchImpl: typeof fetch = fetch,
                                  locateFn?: () => Promise<Location>): Promise<Response> {
  if (request.method === 'GET' || request.method === 'HEAD') return page(INTRO + FORM);
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, POST' } });

  const origin = new URL(request.url).origin;
  if (!origin.startsWith('https://')) return error('请通过 https 地址访问此页面（Telegram 只接受 https 的 Webhook）。', 400);

  const raw = await request.text();
  if (raw.length > MAX_FORM_BYTES) return error('提交内容过长。', 413);
  const token = (new URLSearchParams(raw).get('token') ?? '').trim();

  let cfg;
  try {
    cfg = loadConfig(configText);
  } catch (e) {
    // Config messages name field paths only and never contain secret values.
    return error(`配置无效：${safeError(e)}。请在 Cloudflare 控制台的 Worker → Settings → Variables and Secrets 中修改 CONFIG，再重新提交。`, 422);
  }
  if (!token || !safeEqual(token, cfg.botToken)) return error('Bot Token 不正确。', 403);

  const [result, where] = await Promise.all([
    registerWebhook(cfg.botToken, origin, fetchImpl).then(
      (info) => ({ info }),
      (failure: unknown) => ({ failure })),
    locationHtml(locateFn),
  ]);
  if ('failure' in result) {
    const f = result.failure;
    return error(`设置 Webhook 失败：${f instanceof AppError ? f.message : safeError(f)}`, 502, where);
  }
  const { info } = result;

  const [summary, ...details] = describeConfig(cfg);
  return page(`<div class="ok">
  <p>✅ 配置检查通过：${escapeHtml(summary!)}</p>
  <pre>${escapeHtml(details.join('\n'))}</pre>
  <p>✅ Webhook 已设置：<code>${escapeHtml(info.url)}</code>（待处理 ${info.pendingUpdateCount} 条）</p>
  ${info.lastErrorMessage ? `<p>Telegram 最近一次投递错误：${escapeHtml(info.lastErrorMessage)}</p>` : ''}
</div>
${where}
<p>现在在 Telegram 里给 Bot 发送 <code>/status</code> 验证。巡检和日报由 Cron 每分钟自动触发，日志可以在 Cloudflare 控制台的 Worker → Logs 中查看。</p>`);
}

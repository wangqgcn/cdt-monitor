/** Telegram Bot API and Bark push notifications. */
import type { Config } from './config.ts';
import { ApiError } from './errors.ts';
import type { Logger } from './log.ts';

const CHUNK = 3000;
const BARK_TITLE = '阿里云 CDT 监控';
const TIMEOUT_MS = 15_000;

export type Keyboard = { text: string; callback_data: string }[][];

/** Outgoing messages; tests replace it with a recorder. */
export interface Notifier {
  /** Call a Telegram Bot API method and return its result. */
  tg(method: string, payload: Record<string, unknown>): Promise<unknown>;
  /** Plain-text message to chat (default: the notification chat), split into chunks. */
  send(text: string, chat?: number, keyboard?: Keyboard): Promise<void>;
  /** Send to the notification chat and Bark. True when at least one channel succeeded. */
  notify(text: string): Promise<boolean>;
}

function oneLine(value: unknown, limit = 120): string {
  return String(value).replace(/[\r\n]+/g, ' ').slice(0, limit);
}

/** Telegram Bot API call. The URL embeds the token, so exceptions are never echoed. */
export async function telegram(token: string, method: string, payload: Record<string, unknown>,
                               fetchImpl: typeof fetch = fetch): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new ApiError(`Telegram ${method} 请求失败（${error instanceof Error ? error.name : 'Error'}）`);
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new ApiError(`Telegram ${method} 返回非 JSON（HTTP ${response.status}）`);
  }
  const obj = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null;
  if (!obj || !obj.ok) {
    const detail = obj
      ? `${obj.error_code ?? response.status} ${oneLine(obj.description ?? '')}`.trim()
      : String(response.status);
    throw new ApiError(`Telegram ${method} 被拒绝（${detail}）`);
  }
  return obj.result;
}

export function createNotifier(cfg: Config, log: Logger, fetchImpl: typeof fetch = fetch): Notifier {
  const tg: Notifier['tg'] = (method, payload) => telegram(cfg.botToken, method, payload, fetchImpl);

  const send: Notifier['send'] = async (text, chat, keyboard) => {
    // Split by code points so emoji are never cut in half. No Markdown: avoids injection and escaping.
    const chars = Array.from(text);
    for (let start = 0; start < chars.length; start += CHUNK) {
      const payload: Record<string, unknown> = {
        chat_id: chat ?? cfg.chatId,
        text: chars.slice(start, start + CHUNK).join(''),
      };
      if (keyboard && start + CHUNK >= chars.length) payload.reply_markup = { inline_keyboard: keyboard };
      await tg('sendMessage', payload);
    }
  };

  const notify: Notifier['notify'] = async (text) => {
    let success = false;
    try {
      await send(text);
      success = true;
    } catch (error) {
      log.warn(error instanceof ApiError ? error.message : 'Telegram 通知失败');
    }
    if (cfg.barkUrl) {
      try {
        const response = await fetchImpl(cfg.barkUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: BARK_TITLE, body: text }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const data = (await response.json()) as { code?: number };
        if (!response.ok || data?.code !== 200) throw new Error('Bark rejected');
        success = true;
      } catch {
        log.warn('Bark 通知失败');
      }
    }
    return success;
  };

  return { tg, send, notify };
}

/**
 * Secret for the webhook's X-Telegram-Bot-Api-Secret-Token header, derived from the bot token
 * so there is no extra secret to manage. Only Telegram (told by set-webhook) and the Worker know it.
 */
export async function webhookSecret(botToken: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(botToken), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode('cdt-monitor-webhook')));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time string comparison for the webhook secret. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

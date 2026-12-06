/** Telegram webhook registration, shared by the /setup page and scripts/cli.ts. */
import type { Config } from './config.ts';
import { telegram, webhookSecret } from './notifier.ts';

export const WEBHOOK_PATH = '/telegram';

export const COMMANDS = [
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

export interface WebhookInfo {
  url: string;
  pendingUpdateCount: number;
  lastErrorMessage: string;
}

/** Point the bot at <origin>/telegram, register the command menu and read the result back. */
export async function registerWebhook(botToken: string, origin: string,
                                      fetchImpl: typeof fetch = fetch): Promise<WebhookInfo> {
  const url = origin.replace(/\/+$/, '') + WEBHOOK_PATH;
  await telegram(botToken, 'setWebhook', {
    url,
    secret_token: await webhookSecret(botToken),
    allowed_updates: ['message', 'callback_query'],
    // One update at a time, in order: the Worker deduplicates by increasing update_id.
    max_connections: 1,
  }, fetchImpl);
  await telegram(botToken, 'setMyCommands', { commands: COMMANDS }, fetchImpl);
  const info = (await telegram(botToken, 'getWebhookInfo', {}, fetchImpl)) as Record<string, unknown> | null;
  return {
    url: String(info?.url ?? ''),
    pendingUpdateCount: Number(info?.pending_update_count ?? 0),
    lastErrorMessage: String(info?.last_error_message ?? ''),
  };
}

/** Human-readable summary of a valid config (no secrets). */
export function describeConfig(cfg: Config): string[] {
  const s = cfg.settings;
  return [
    `${cfg.accounts.size} 个账号，${cfg.instances.length} 个实例`,
    ...cfg.instances.map((inst) => `${inst.name}  ${inst.instanceId}  ${inst.region}  账号=${inst.account.key}`
      + `（${inst.account.site}）  阈值=${inst.trafficLimitGib} GiB  ${inst.enabled ? '监控中' : '配置停用'}`),
    `巡检间隔 ${s.monitorIntervalSeconds}s，日报 ${s.reportTime}（${s.timezone}）`,
  ];
}

/** Instance status text and the daily report. */
import { cached, itemsOf, trafficFor } from './aliyun.ts';
import type { Account, Instance } from './config.ts';
import { type Ctx, fmtG, isPaused } from './context.ts';
import { ApiError } from './errors.ts';
import { format2, moneyText, parseDecimal, sumMoney } from './money.ts';
import { isRecord } from './store.ts';
import { formatDate, formatDateTime, formatMonth, reportWindowDay } from './time.ts';

export const REPORT_KEY = 'report';
export const MAX_ATTEMPTS = 3;

const accountKey = (account: Account) => `${account.accessKeyId}@${account.billEndpoint}`;

export async function statusText(ctx: Ctx, inst: Instance, cache: Map<string, unknown>): Promise<string> {
  const { timezone } = ctx.cfg.settings;
  const now = ctx.now();
  const lines = [`👤 ${inst.name}`, `⏱ ${formatDateTime(now, timezone)}`];
  if (!inst.enabled) {
    lines.push('⛔ config.json 中已停用自动监控（enabled=false）');
  } else {
    try {
      if (await isPaused(ctx, inst.instanceId)) lines.push('⏸ 自动监控已暂停');
    } catch {
      lines.push('⚠️ 暂停状态读取失败');
    }
  }
  const { account } = inst;
  try {
    const info = await ctx.cloud.describeInstance(inst);
    if (!info) {
      lines.push('🖥 实例不存在或无权限查看');
    } else {
      const ip = info.EipAddress?.IpAddress || info.PublicIpAddress?.IpAddress?.[0] || '无公网 IP';
      const spec = `${info.Cpu ?? '?'}C${fmtG(Number(info.Memory ?? 0) / 1024)}G`;
      lines.push(`🖥 ${info.Status} (${spec})`, `🌐 IP: ${ip}`);
    }
  } catch {
    lines.push('🖥 状态查询失败');
  }
  try {
    const totals = await cached(cache, `traffic:${account.accessKeyId}`, () => ctx.cloud.trafficByRegion(account));
    const amount = trafficFor(inst, totals);
    const limit = inst.trafficLimitGib;
    lines.push(`📉 地域流量: ${amount.toFixed(2)} GiB (${(amount / limit * 100).toFixed(1)}%) / 阈值 ${fmtG(limit)} GiB`);
  } catch {
    lines.push('📉 地域流量: 查询失败或暂无明细');
  }
  const cycle = formatMonth(now, timezone);
  try {
    const all = await cached(cache, `bills:${cycle}:${accountKey(account)}`, () => ctx.cloud.instanceBills(account, cycle));
    const items = all.filter((i) => i.InstanceID === inst.instanceId && i.ProductCode === 'ecs');
    lines.push('💰 ECS 当月账单（税前）: ' + moneyText(sumMoney(items), account.currency));
  } catch {
    lines.push('💰 ECS 账单: 查询失败');
  }
  try {
    const data = await cached(cache, `balance:${accountKey(account)}`, () => ctx.cloud.billApi(account, 'QueryAccountBalance'));
    const value = parseDecimal(data.AvailableAmount, true);
    lines.push(`💳 账号余额: ${format2(value)} ${data.Currency || account.currency}`);
  } catch {
    lines.push('💳 账号余额: 查询失败');
  }
  return lines.join('\n');
}

export async function buildReport(ctx: Ctx): Promise<string> {
  const { timezone } = ctx.cfg.settings;
  const now = ctx.now();
  const cycle = formatMonth(now, timezone);
  const cache = new Map<string, unknown>();
  const parts = [`📊 阿里云 CDT 每日汇报\n📅 ${formatDate(now, timezone)}`];
  const accounts = new Map<string, Account>();
  for (const inst of ctx.cfg.instances) {
    parts.push(await statusText(ctx, inst, cache));
    if (!accounts.has(accountKey(inst.account))) accounts.set(accountKey(inst.account), inst.account);
  }
  // The same Alibaba account configured with different AccessKeys cannot be deduplicated.
  for (const account of accounts.values()) {
    let text: string;
    try {
      const data = await ctx.cloud.billApi(account, 'QueryBillOverview', { BillingCycle: cycle });
      text = moneyText(sumMoney(itemsOf(data)), account.currency);
    } catch {
      text = '查询失败';
    }
    parts.push(`💰 账号 ${account.key} 当月总账单（税前）: ${text}`);
  }
  ctx.log.info(`已生成日报：实例 ${ctx.cfg.instances.length} 个，账号凭据 ${accounts.size} 组`);
  return parts.join('\n\n');
}

export async function sendReport(ctx: Ctx): Promise<void> {
  if (!(await ctx.notifier.notify(await buildReport(ctx)))) throw new ApiError('日报所有通知渠道发送失败');
}

interface ReportState {
  day: string;
  attempts: number;
  sent: boolean;
}

/** Called every minute: send once per day inside the window, at most MAX_ATTEMPTS tries. */
export async function scheduledReport(ctx: Ctx, send: (ctx: Ctx) => Promise<void> = sendReport): Promise<void> {
  const { reportTime, timezone } = ctx.cfg.settings;
  const day = reportWindowDay(reportTime, ctx.now(), timezone);
  if (day === null) return;
  const stored = await ctx.store.get<unknown>(REPORT_KEY);
  let data: ReportState;
  if (isRecord(stored) && stored.day === day && typeof stored.attempts === 'number') {
    data = stored as unknown as ReportState;
  } else {
    data = { day, attempts: 0, sent: false };
  }
  if (data.sent || data.attempts >= MAX_ATTEMPTS) return;
  data.attempts += 1;
  await ctx.store.put(REPORT_KEY, data);
  await send(ctx);
  data.sent = true;
  await ctx.store.put(REPORT_KEY, data);
}

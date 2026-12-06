/** Traffic patrol: stop instances over the threshold, start stopped ones that are under it. */
import { cached, trafficFor } from './aliyun.ts';
import type { Instance } from './config.ts';
import { type Ctx, effectivePaused, fmtG } from './context.ts';
import { ApiError, safeError } from './errors.ts';
import { isRecord } from './store.ts';

export const STATE_KEY = 'monitor';
export const START_FAILURE_LIMIT = 3;          // after this many failed starts ...
export const START_RETRY_MS = 30 * 60_000;     // ... retry only every 30 minutes
export const FAILURE_ALERT_THRESHOLD = 3;      // consecutive failed checks before alerting
const HOUR = 3_600_000;

/** Per-instance patrol state. Timestamps are epoch ms. */
export interface MonitorEntry {
  check_failures?: number;
  start_failures?: number;
  last_start?: number;
  start_pending?: boolean;
  blind?: boolean;
  over_notice?: number;
  start_notice?: number;
  start_error_notice?: number;
  error_notice?: number;
}
type NoticeKey = 'over_notice' | 'start_notice' | 'start_error_notice' | 'error_notice';

/** notify() at most once per cooldown; the timestamp is kept in the entry. */
export async function alert(ctx: Ctx, entry: MonitorEntry, key: NoticeKey, text: string, cooldownMs = HOUR) {
  const now = ctx.now();
  if (now - (entry[key] ?? 0) >= cooldownMs && (await ctx.notifier.notify(text))) entry[key] = now;
}

async function monitorOne(ctx: Ctx, inst: Instance, entry: MonitorEntry, cache: Map<string, unknown>) {
  const { account } = inst;
  const totals = await cached(cache, `traffic:${account.accessKeyId}`, () => ctx.cloud.trafficByRegion(account));
  const total = trafficFor(inst, totals);
  const info = await ctx.cloud.describeInstance(inst);
  if (!info) throw new ApiError('实例不存在或不可见，无法恢复已删除实例');
  const status = info.Status;
  const limit = inst.trafficLimitGib;
  const usage = `${total.toFixed(2)}/${fmtG(limit)} GiB`;

  if (total >= limit) {
    if (status === 'Running') {
      await ctx.cloud.power(inst, 'StopInstance');
      ctx.log.warn(`[${inst.name}] ${usage}，已提交停止请求`);
      await alert(ctx, entry, 'over_notice', `🛑 ${inst.name}：地域流量 ${usage}，已提交停止请求。`, 24 * HOUR);
    } else {
      ctx.log.info(`[${inst.name}] 超过阈值（${usage}），状态 ${status}，不开机`);
    }
    return;
  }

  if (status === 'Running') {
    if (entry.start_pending) {
      delete entry.start_pending;
      await ctx.notifier.notify(`✅ ${inst.name} 已恢复运行`);
    }
    entry.start_failures = 0;
    ctx.log.info(`[${inst.name}] 流量安全（${usage}），实例运行中`);
  } else if (status === 'Stopped') {
    const failures = entry.start_failures ?? 0;
    if (failures >= START_FAILURE_LIMIT && ctx.now() - (entry.last_start ?? 0) < START_RETRY_MS) {
      ctx.log.info(`[${inst.name}] 启动失败冷却中`);
      return;
    }
    entry.last_start = ctx.now();
    entry.start_failures = failures + 1;
    try {
      await ctx.cloud.power(inst, 'StartInstance');
      entry.start_pending = true;
      ctx.log.info(`[${inst.name}] 已提交启动请求，下一轮确认状态`);
      await alert(ctx, entry, 'start_notice', `▶️ ${inst.name}：已提交启动请求；地域流量 ${total.toFixed(2)} GiB。`);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      ctx.log.warn(`[${inst.name}] 启动失败：${error.message}`);
      await alert(ctx, entry, 'start_error_notice',
        `⚠️ ${inst.name} 启动失败：${error.message}。连续尝试 ${START_FAILURE_LIMIT} 次后每 30 分钟重试。`);
    }
  } else {
    ctx.log.info(`[${inst.name}] 状态 ${status}，本轮不干预`);
  }
}

export async function runMonitor(ctx: Ctx): Promise<void> {
  const stored = await ctx.store.get<unknown>(STATE_KEY);
  const data: Record<string, MonitorEntry> = isRecord(stored) ? (stored as Record<string, MonitorEntry>) : {};
  const cache = new Map<string, unknown>();

  for (const inst of ctx.cfg.instances) {
    // Shared with the bot and timers: a stale patrol never undoes a manual pause/stop.
    await ctx.actions.run(async () => {
      const entry = (data[inst.instanceId] ??= {});
      const before = JSON.stringify(entry);
      try {
        await checkOne(ctx, inst, entry, cache);
      } finally {
        // Persist per instance, and only on change (keeps Durable Object row writes low).
        if (JSON.stringify(entry) !== before) await ctx.store.put(STATE_KEY, data);
      }
    });
  }

  const known = new Set(ctx.cfg.instances.map((i) => i.instanceId));
  const stale = Object.keys(data).filter((key) => !known.has(key));
  if (stale.length || !isRecord(stored)) {
    for (const key of stale) delete data[key];
    await ctx.store.put(STATE_KEY, data);
  }
}

async function checkOne(ctx: Ctx, inst: Instance, entry: MonitorEntry, cache: Map<string, unknown>) {
  try {
    if (await effectivePaused(ctx, inst)) {
      ctx.log.info(`[${inst.name}] ${inst.enabled ? '监控已暂停' : '已在配置中停用'}`);
      return;
    }
    await monitorOne(ctx, inst, entry, cache);
  } catch (error) {
    const message = safeError(error);
    entry.check_failures = (entry.check_failures ?? 0) + 1;
    ctx.log.error(`[${inst.name}] 巡检失败：${message}`);
    if (entry.check_failures >= FAILURE_ALERT_THRESHOLD) {
      entry.blind = true;
      await alert(ctx, entry, 'error_notice',
        `🚨 ${inst.name}：连续 ${entry.check_failures} 次巡检失败：${message}。本轮未执行流量止损，请人工核对。`);
    }
    return;
  }
  entry.check_failures = 0;
  if (entry.blind) {
    delete entry.blind;
    await ctx.notifier.notify(`✅ 监控恢复：${inst.name}，流量及状态已成功查询。`);
  }
  delete entry.error_notice;
}

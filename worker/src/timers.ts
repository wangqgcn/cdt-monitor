/** Daily start/stop timers, stored under the "timers" key. */
import { getInstance, type Instance } from './config.ts';
import type { Ctx } from './context.ts';
import { executeControl } from './control.ts';
import { safeError, UserError } from './errors.ts';
import { isRecord } from './store.ts';
import { HHMM_RE, nextDue } from './time.ts';

export const TIMERS_KEY = 'timers';
export const MAX_TIMERS = 100;
export const LATE_LIMIT_MS = 5 * 60_000;
export const TIMER_ACTIONS = { start_instance: '开机并恢复监控', stop: '暂停监控并关机' } as const;
export type TimerAction = keyof typeof TIMER_ACTIONS;

export interface Timer {
  id: string;
  iid: string;
  action: TimerAction;
  at: string;
  next_due: number; // epoch ms
  created_by: string;
}

function valid(t: unknown): t is Timer {
  return isRecord(t)
    && typeof t.action === 'string' && Object.hasOwn(TIMER_ACTIONS, t.action)
    && typeof t.id === 'string' && !!t.id
    && typeof t.iid === 'string' && !!t.iid
    && typeof t.at === 'string' && HHMM_RE.test(t.at)
    && typeof t.next_due === 'number' && Number.isFinite(t.next_due);
}

export async function loadTimers(ctx: Ctx): Promise<Timer[]> {
  const data = await ctx.store.get<unknown>(TIMERS_KEY);
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  return data.filter((t): t is Timer => {
    if (!valid(t) || seen.has(t.id)) {
      ctx.log.warn('丢弃一条格式异常的定时计划');
      return false;
    }
    seen.add(t.id);
    return true;
  });
}

export async function saveTimers(ctx: Ctx, timers: Timer[]): Promise<void> {
  await ctx.store.put(TIMERS_KEY, timers);
}

export function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Caller holds ctx.actions. */
export async function addTimer(ctx: Ctx, inst: Instance, action: TimerAction, at: string, actor: string,
                               maxTimers = MAX_TIMERS): Promise<string> {
  if (!Object.hasOwn(TIMER_ACTIONS, action)) throw new UserError('不支持的计划操作');
  const timers = await loadTimers(ctx);
  if (timers.some((t) => t.iid === inst.instanceId && t.at === at)) {
    throw new UserError('该实例在这个时刻已经有计划，请先删除旧计划');
  }
  if (timers.length >= maxTimers) throw new UserError(`最多保存 ${maxTimers} 条定时计划`);
  const id = randomHex(6);
  timers.push({
    id, iid: inst.instanceId, action, at,
    next_due: nextDue(at, ctx.cfg.settings.timezone, ctx.now()), created_by: actor,
  });
  await saveTimers(ctx, timers);
  return id;
}

/** Caller holds ctx.actions. */
export async function deleteTimer(ctx: Ctx, timerId: string): Promise<void> {
  const timers = await loadTimers(ctx);
  const remaining = timers.filter((t) => t.id !== timerId);
  if (remaining.length === timers.length) throw new UserError('计划已经不存在');
  await saveTimers(ctx, remaining);
}

export async function runDueTimers(ctx: Ctx): Promise<void> {
  await ctx.actions.run(async () => {
    const tz = ctx.cfg.settings.timezone;
    const timers = await loadTimers(ctx);
    for (const t of [...timers].sort((a, b) => a.next_due - b.next_due)) {
      const now = ctx.now();
      if (t.next_due > now) continue;
      const late = now - t.next_due;
      // Consume before the cloud call: a crash never replays the action.
      t.next_due = nextDue(t.at, tz, now);
      await saveTimers(ctx, timers);
      const inst = getInstance(ctx.cfg, t.iid);
      if (!inst) {
        ctx.log.warn(`计划 ${t.id} 的实例已从配置删除`);
        continue;
      }
      if (late > LATE_LIMIT_MS) {
        await ctx.notifier.notify(`⚠️ 定时计划 ${t.id}：${inst.name} ${t.at} 已错过超过 5 分钟，本次跳过，保留下一天计划。`);
        continue;
      }
      try {
        await executeControl(ctx, inst, t.action, `timer:${t.id}`);
      } catch (error) {
        const message = safeError(error);
        ctx.log.error(`定时计划 ${t.id} 失败：${message}`);
        await ctx.notifier.notify(`⚠️ ${inst.name} 定时计划 ${t.id} 执行失败：${message}。本次不自动重放，请核对状态和监控暂停设置。`);
        continue;
      }
      const text = `⏰ ${inst.name} 定时计划 ${t.id} 已处理：${TIMER_ACTIONS[t.action]}。请查询实例最终状态。`;
      ctx.log.info(text);
      await ctx.notifier.notify(text);
    }
  });
}

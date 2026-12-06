import type { Cloud } from './aliyun.ts';
import type { Config, Instance } from './config.ts';
import type { Logger } from './log.ts';
import type { Notifier } from './notifier.ts';
import { isRecord, type Mutex, type Store } from './store.ts';

/** Everything a job needs; the Durable Object builds one per event, tests build fakes. */
export interface Ctx {
  cfg: Config;
  store: Store;
  cloud: Cloud;
  notifier: Notifier;
  log: Logger;
  actions: Mutex;
  now(): number; // epoch ms
}

// ---------------------------------------------------------------- pause flags
// Telegram /pause, /stop and the daily stop timers set paused=true; /resume, /start_instance
// and start timers clear it. `enabled: false` in config.json always wins.

export interface PauseEntry {
  paused: boolean;
  updated_at: string;
  by: string;
}

const PAUSES = 'instances';

export async function loadPauses(ctx: Ctx): Promise<Record<string, PauseEntry>> {
  const data = await ctx.store.get<unknown>(PAUSES);
  return isRecord(data) ? (data as Record<string, PauseEntry>) : {};
}

export async function isPaused(ctx: Ctx, instanceId: string): Promise<boolean> {
  return (await loadPauses(ctx))[instanceId]?.paused === true;
}

/** Callers hold ctx.actions, so read-modify-write cannot interleave. */
export async function setPaused(ctx: Ctx, instanceId: string, paused: boolean, actor: string): Promise<void> {
  const data = await loadPauses(ctx);
  data[instanceId] = { paused, updated_at: new Date(ctx.now()).toISOString(), by: actor };
  await ctx.store.put(PAUSES, data);
}

export async function effectivePaused(ctx: Ctx, inst: Instance): Promise<boolean> {
  return !inst.enabled || (await isPaused(ctx, inst.instanceId));
}

export async function statusTag(ctx: Ctx, inst: Instance): Promise<string> {
  if (!inst.enabled) return ' [配置停用]';
  try {
    return (await isPaused(ctx, inst.instanceId)) ? ' [暂停]' : '';
  } catch {
    return ' [暂停状态未知]';
  }
}

/** Python's '{:g}' for the usual threshold values: 180 -> "180", 18.5 -> "18.5". */
export function fmtG(value: number): string {
  return String(Number(value.toPrecision(6)));
}

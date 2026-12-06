/** Telegram bot (webhook): admin-only commands, two-step confirmation for every control. */
import { findInstances, getInstance, type Instance } from './config.ts';
import { type Ctx, statusTag } from './context.ts';
import { DESCRIPTIONS, executeControl, requireEnabled } from './control.ts';
import { ApiError, safeError, UserError } from './errors.ts';
import type { Keyboard } from './notifier.ts';
import { buildReport, statusText } from './report.ts';
import { isRecord } from './store.ts';
import { formatShort, nextDue } from './time.ts';
import { addTimer, deleteTimer, loadTimers, randomHex, TIMER_ACTIONS, type TimerAction } from './timers.ts';

export const CONFIRM_TTL_MS = 120_000;
export const MAX_MESSAGE_AGE_S = 120;
export const PENDING_KEY = 'pending';
export const UPDATE_KEY = 'tg_update';
const CONTROL_COMMANDS = ['start_instance', 'stop', 'reboot', 'pause', 'resume'] as const;

export const HELP = `/menu 选择实例及操作
/list 查看实例列表
/status [实例ID或唯一备注] 查询状态和账单
/start_instance <实例ID或备注> 开机并恢复监控（仍检查流量阈值）
/stop <实例ID或备注> 暂停自动监控并关机
/reboot <实例ID或备注> 重启
/pause <实例ID或备注> 暂停自动监控
/resume <实例ID或备注> 恢复自动监控
/timers [实例ID或备注] 查看每天重复的计划
/timer_add <实例ID或备注> start|stop HH:MM 添加每日计划
/timer_del <计划ID> 删除计划
/report 立即生成一份日报
所有控制操作需要二次确认。/resume 后监控将按阈值自动开关机。`;

/** A control waiting for its confirmation button; stored so any Worker isolate can finish it. */
export interface Pending {
  actor: number;
  chat: number;
  iid: string;
  action: string;
  expires: number; // epoch ms
  timer_action?: TimerAction;
  at?: string;
  timer_id?: string;
}

export interface TgUser { id?: number }
export interface TgChat { id?: number }
export interface TgMessage { date?: number; text?: string; from?: TgUser; chat?: TgChat }
export interface TgCallback { id?: string; data?: string; from?: TgUser; message?: TgMessage }
export interface TgUpdate { update_id?: number; message?: TgMessage; callback_query?: TgCallback }

function confirmKeyboard(nonce: string): Keyboard {
  return [[{ text: '确认', callback_data: 'confirm|' + nonce }, { text: '取消', callback_data: 'cancel|' + nonce }]];
}

export function instanceKeyboard(inst: Instance): Keyboard {
  const iid = inst.instanceId;
  return [
    [{ text: '刷新状态', callback_data: 'status|' + iid }],
    [{ text: '开机/恢复监控', callback_data: 'start_instance|' + iid }, { text: '暂停并关机', callback_data: 'stop|' + iid }],
    [{ text: '重启', callback_data: 'reboot|' + iid }],
    [{ text: '暂停监控', callback_data: 'pause|' + iid }, { text: '恢复监控', callback_data: 'resume|' + iid }],
    [{ text: '定时计划', callback_data: 'timers|' + iid }],
  ];
}

async function loadPending(ctx: Ctx): Promise<Record<string, Pending>> {
  const data = await ctx.store.get<unknown>(PENDING_KEY);
  const now = ctx.now();
  const result: Record<string, Pending> = {};
  if (isRecord(data)) {
    for (const [nonce, item] of Object.entries(data)) {
      if (isRecord(item) && typeof item.expires === 'number' && item.expires > now) result[nonce] = item as unknown as Pending;
    }
  }
  return result;
}

async function remember(ctx: Ctx, item: Omit<Pending, 'expires'>): Promise<string> {
  const pending = await loadPending(ctx); // drops expired entries
  const nonce = randomHex(8);
  pending[nonce] = { ...item, expires: ctx.now() + CONFIRM_TTL_MS };
  await ctx.store.put(PENDING_KEY, pending);
  return nonce;
}

function one(ctx: Ctx, identity: string): Instance {
  const matches = findInstances(ctx.cfg, identity);
  if (matches.length !== 1) throw new UserError('请提供唯一实例 ID 或备注');
  return matches[0]!;
}

async function requestControl(ctx: Ctx, actor: number, chat: number, inst: Instance, action: keyof typeof DESCRIPTIONS) {
  if (action === 'start_instance' || action === 'resume') requireEnabled(inst);
  const nonce = await remember(ctx, { actor, chat, iid: inst.instanceId, action });
  await ctx.notifier.send(`确认对 ${inst.name} 执行：${DESCRIPTIONS[action]}？（2分钟内有效）`, chat, confirmKeyboard(nonce));
}

async function apply(ctx: Ctx, actor: number, chat: number, nonce: string): Promise<void> {
  await ctx.actions.run(async () => {
    const pending = await loadPending(ctx);
    const item = pending[nonce];
    if (!item || item.actor !== actor || item.chat !== chat) {
      await ctx.notifier.send('确认已过期或不属于当前用户，请重新操作。', chat);
      return;
    }
    // Consume before acting: a retried click or update never runs the action twice.
    delete pending[nonce];
    await ctx.store.put(PENDING_KEY, pending);
    if (!ctx.cfg.adminUsers.includes(actor)) return;
    if (item.action === 'timer_del') {
      await deleteTimer(ctx, item.timer_id!);
      await ctx.notifier.send('已删除计划；实例当前状态及暂停设置保持不变。', chat);
      return;
    }
    const inst = getInstance(ctx.cfg, item.iid);
    if (!inst) throw new UserError('实例已从配置移除');
    if (item.action === 'timer_add') {
      const id = await addTimer(ctx, inst, item.timer_action!, item.at!, `tg:${actor}`);
      await ctx.notifier.send(`已添加计划 ${id}：每天 ${item.at}（${ctx.cfg.settings.timezone}）${TIMER_ACTIONS[item.timer_action!]}。`, chat);
      return;
    }
    await executeControl(ctx, inst, item.action, `tg:${actor}`);
    await ctx.notifier.send('操作已处理。开关机/重启为异步请求，请刷新状态确认。', chat);
  });
}

async function cancel(ctx: Ctx, actor: number, chat: number, nonce: string): Promise<void> {
  const pending = await loadPending(ctx);
  const item = pending[nonce];
  if (item && item.actor === actor && item.chat === chat) {
    delete pending[nonce];
    await ctx.store.put(PENDING_KEY, pending);
  }
  await ctx.notifier.send('已取消。', chat);
}

async function timerCommand(ctx: Ctx, actor: number, chat: number, command: string, arg: string): Promise<void> {
  const { timezone } = ctx.cfg.settings;
  if (command === 'timers') {
    let items = await loadTimers(ctx);
    if (arg) {
      const inst = one(ctx, arg);
      items = items.filter((t) => t.iid === inst.instanceId);
    }
    const lines = [`⏰ 每日定时计划（${timezone}）`];
    for (const t of items) {
      const name = getInstance(ctx.cfg, t.iid)?.name ?? t.iid;
      lines.push(`${t.id} | ${name} | 每天 ${t.at} ${TIMER_ACTIONS[t.action]} | 下次 ${formatShort(t.next_due, timezone)}`);
    }
    if (!items.length) lines.push('暂无计划');
    lines.push('添加：/timer_add 实例ID或备注 start 08:00 或 /timer_add 实例ID或备注 stop 23:00');
    lines.push('删除：/timer_del 计划ID');
    await ctx.notifier.send(lines.join('\n'), chat);
    return;
  }
  let item: Omit<Pending, 'expires'>;
  let description: string;
  if (command === 'timer_add') {
    const match = /^(.*\S)\s+(\S+)\s+(\S+)$/s.exec(arg);
    if (!match || (match[2] !== 'start' && match[2] !== 'stop')) {
      throw new UserError('用法：/timer_add 实例ID或备注 start|stop HH:MM');
    }
    const [, identity, kind, at] = match as unknown as [string, string, string, string];
    nextDue(at, timezone, ctx.now()); // validates HH:MM
    const inst = one(ctx, identity);
    const timerAction: TimerAction = kind === 'start' ? 'start_instance' : 'stop';
    if (timerAction === 'start_instance') requireEnabled(inst);
    item = { actor, chat, iid: inst.instanceId, action: 'timer_add', timer_action: timerAction, at };
    description = `为 ${inst.name} 添加每天 ${at}（${timezone}）${TIMER_ACTIONS[timerAction]}的计划`;
  } else {
    const timer = (await loadTimers(ctx)).find((t) => t.id === arg);
    if (!timer) throw new UserError('未找到这个计划 ID');
    item = { actor, chat, iid: timer.iid, action: 'timer_del', timer_id: timer.id };
    description = `删除计划 ${timer.id}`;
  }
  const nonce = await remember(ctx, item);
  await ctx.notifier.send(`确认${description}？（2分钟内有效）`, chat, confirmKeyboard(nonce));
}

async function dispatch(ctx: Ctx, actor: number, chat: number, callback: TgCallback | undefined, message: TgMessage) {
  let command: string;
  let arg: string;
  if (callback) {
    const data = callback.data ?? '';
    const bar = data.indexOf('|');
    command = bar < 0 ? data : data.slice(0, bar);
    arg = bar < 0 ? '' : data.slice(bar + 1);
  } else {
    const text = (message.text ?? '').trim();
    const space = text.indexOf(' ');
    const first = space < 0 ? text : text.slice(0, space);
    arg = space < 0 ? '' : text.slice(space + 1);
    command = first.split('@')[0]!.replace(/^\/+/, '');
  }
  arg = arg.trim();
  const { cfg } = ctx;

  if (callback && (command === 'confirm' || command === 'cancel')) {
    await (command === 'confirm' ? apply(ctx, actor, chat, arg) : cancel(ctx, actor, chat, arg));
    return;
  }
  if (command === 'timers' || command === 'timer_add' || command === 'timer_del') {
    await timerCommand(ctx, actor, chat, command, arg);
    return;
  }
  if (command === 'start' || command === 'help') {
    await ctx.notifier.send(HELP, chat);
    return;
  }
  if (command === 'list') {
    const lines = [];
    for (const i of cfg.instances) lines.push(`${i.name} (${i.region}) ${i.instanceId}${await statusTag(ctx, i)}`);
    await ctx.notifier.send(lines.join('\n'), chat);
    return;
  }
  if (command === 'report') {
    await ctx.notifier.send(await buildReport(ctx), chat);
    return;
  }
  if (command === 'menu' || (command === 'status' && !arg && cfg.instances.length > 1)) {
    await ctx.notifier.send('请选择实例：', chat,
      cfg.instances.map((i) => [{ text: i.name, callback_data: 'status|' + i.instanceId }]));
    return;
  }
  const matches = arg ? findInstances(cfg, arg) : cfg.instances.length === 1 ? [...cfg.instances] : [];
  if (matches.length !== 1) {
    await ctx.notifier.send('请用 /menu 选择实例，或提供唯一实例 ID 或备注。', chat);
    return;
  }
  const inst = matches[0]!;
  if (command === 'status') {
    await ctx.notifier.send(await statusText(ctx, inst, new Map()), chat, instanceKeyboard(inst));
  } else if ((CONTROL_COMMANDS as readonly string[]).includes(command)) {
    await requestControl(ctx, actor, chat, inst, command as (typeof CONTROL_COMMANDS)[number]);
  } else {
    await ctx.notifier.send(HELP, chat);
  }
}

/** Handle one update. Never throws: failures are reported to the chat. */
export async function handleUpdate(ctx: Ctx, update: TgUpdate): Promise<void> {
  const callback = update.callback_query;
  const message = (callback ? callback.message : update.message) ?? {};
  const actor = (callback ?? message).from?.id;
  const chat = message.chat?.id;
  if (callback?.id) {
    try {
      await ctx.notifier.tg('answerCallbackQuery', { callback_query_id: callback.id });
    } catch {
      // the button spinner just times out
    }
  }
  if (typeof actor !== 'number' || !ctx.cfg.adminUsers.includes(actor) || typeof chat !== 'number') return;
  // Messages queued while the bot was unreachable are stale; button clicks have their own TTL.
  if (!callback && ctx.now() / 1000 - (message.date ?? 0) > MAX_MESSAGE_AGE_S) return;
  try {
    await dispatch(ctx, actor, chat, callback, message);
  } catch (error) {
    const text = safeError(error);
    ctx.log.warn(`Bot 操作失败：${text}`);
    try {
      await ctx.notifier.send(`操作未完成：${text}。若操作是暂停并关机，暂停设置可能已经保存，请刷新核对。`, chat);
    } catch (sendError) {
      ctx.log.warn(sendError instanceof ApiError ? sendError.message : 'Telegram 回复失败');
    }
  }
}

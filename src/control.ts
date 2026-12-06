/** Control actions shared by Telegram confirmations and daily timers. Callers hold ctx.actions. */
import { trafficFor } from './aliyun.ts';
import type { Instance } from './config.ts';
import { type Ctx, setPaused } from './context.ts';
import { UserError } from './errors.ts';

export const DESCRIPTIONS = {
  stop: '暂停自动监控并提交关机',
  start_instance: '检查地域流量后开机并恢复监控',
  reboot: '提交重启',
  pause: '暂停自动监控',
  resume: '恢复自动监控，之后可能按阈值自动开机或止损关机',
} as const;
export type ControlAction = keyof typeof DESCRIPTIONS;

export function isControlAction(value: unknown): value is ControlAction {
  return typeof value === 'string' && Object.hasOwn(DESCRIPTIONS, value);
}

export function requireEnabled(inst: Instance): void {
  if (!inst.enabled) throw new UserError(`${inst.name} 在 config.json 中 enabled=false，请先修改配置并重新上传`);
}

export async function executeControl(ctx: Ctx, inst: Instance, action: string, actor: string): Promise<void> {
  if (!isControlAction(action)) throw new UserError('不支持的操作');
  if (action === 'stop' || action === 'pause') {
    // Pause first so the next patrol cannot start the instance again.
    await setPaused(ctx, inst.instanceId, true, actor);
    if (action === 'stop') {
      const info = await ctx.cloud.describeInstance(inst);
      if (!info) throw new UserError('实例不存在或不可见；自动监控已暂停');
      if (info.Status === 'Running') {
        await ctx.cloud.power(inst, 'StopInstance');
      } else if (info.Status !== 'Stopped' && info.Status !== 'Stopping') {
        throw new UserError('当前状态暂不允许关机；自动监控已暂停，请稍后重试');
      }
    }
  } else if (action === 'start_instance') {
    requireEnabled(inst);
    const total = trafficFor(inst, await ctx.cloud.trafficByRegion(inst.account));
    if (total >= inst.trafficLimitGib) throw new UserError('地域流量已达到阈值，拒绝开机');
    const info = await ctx.cloud.describeInstance(inst);
    if (!info) throw new UserError('实例不存在或不可见');
    if (info.Status === 'Stopped') {
      await ctx.cloud.power(inst, 'StartInstance');
    } else if (info.Status !== 'Running' && info.Status !== 'Starting') {
      throw new UserError('实例状态暂不允许启动');
    }
    await setPaused(ctx, inst.instanceId, false, actor);
  } else if (action === 'resume') {
    requireEnabled(inst);
    await setPaused(ctx, inst.instanceId, false, actor);
  } else if (action === 'reboot') {
    await ctx.cloud.power(inst, 'RebootInstance');
  }
}

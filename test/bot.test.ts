import { describe, expect, it } from 'vitest';
import { handleUpdate, PENDING_KEY, type Pending, type TgUpdate } from '../src/bot.ts';
import { isPaused, setPaused } from '../src/context.ts';
import { executeControl } from '../src/control.ts';
import { loadTimers } from '../src/timers.ts';
import { ADMIN, CHAT, HK, makeCtx, sample, type TestCtx } from './helpers.ts';

function textUpdate(ctx: TestCtx, text: string, user = ADMIN): TgUpdate {
  return { update_id: 1, message: { date: Math.floor(ctx.now() / 1000), text, from: { id: user }, chat: { id: CHAT } } };
}

function button(data: string, user = ADMIN): TgUpdate {
  return { update_id: 2, callback_query: { id: 'cb', data, from: { id: user }, message: { chat: { id: CHAT } } } };
}

const pending = (ctx: TestCtx) => (ctx.store.data.get(PENDING_KEY) ?? {}) as Record<string, Pending>;
const onlyNonce = (ctx: TestCtx) => Object.keys(pending(ctx))[0]!;

describe('bot', () => {
  it('ignores non-admins', async () => {
    const ctx = makeCtx();
    await handleUpdate(ctx, textUpdate(ctx, '/pause 香港', 7));
    expect(ctx.notifier.sent).toEqual([]);
  });

  it('ignores stale messages', async () => {
    const ctx = makeCtx();
    const update = textUpdate(ctx, '/list');
    ctx.clock.now += 10 * 60_000;
    await handleUpdate(ctx, update);
    expect(ctx.notifier.sent).toEqual([]);
  });

  it('requires confirmation for pause', async () => {
    const ctx = makeCtx();
    await handleUpdate(ctx, textUpdate(ctx, '/pause 香港'));
    expect(await isPaused(ctx, HK)).toBe(false);
    expect(ctx.notifier.last).toContain('确认对 香港 执行');
    const nonce = onlyNonce(ctx);

    await handleUpdate(ctx, button('confirm|' + nonce, 99)); // other user: ignored
    expect(await isPaused(ctx, HK)).toBe(false);

    await handleUpdate(ctx, button('confirm|' + nonce));
    expect(await isPaused(ctx, HK)).toBe(true);
    expect(pending(ctx)).toEqual({});
    expect(ctx.notifier.calls.some(([method]) => method === 'answerCallbackQuery')).toBe(true);
  });

  it('rejects an expired confirmation', async () => {
    const ctx = makeCtx();
    await handleUpdate(ctx, textUpdate(ctx, '/stop 香港'));
    const nonce = onlyNonce(ctx);
    ctx.clock.now += 121_000;
    await handleUpdate(ctx, button('confirm|' + nonce));
    expect(ctx.cloud.powerCalls).toEqual([]);
    expect(ctx.notifier.last).toContain('已过期');
  });

  it('does not run a confirmation twice', async () => {
    const ctx = makeCtx();
    await handleUpdate(ctx, textUpdate(ctx, '/reboot 香港'));
    const nonce = onlyNonce(ctx);
    await handleUpdate(ctx, button('confirm|' + nonce));
    await handleUpdate(ctx, button('confirm|' + nonce));
    expect(ctx.cloud.powerCalls).toEqual([[HK, 'RebootInstance']]);
  });

  it('adds and deletes timers through confirmations', async () => {
    const ctx = makeCtx();
    await handleUpdate(ctx, textUpdate(ctx, '/timer_add 香港 stop 23:00'));
    await handleUpdate(ctx, button('confirm|' + onlyNonce(ctx)));
    const items = await loadTimers(ctx);
    expect(items.map((t) => [t.iid, t.action, t.at])).toEqual([[HK, 'stop', '23:00']]);

    await handleUpdate(ctx, textUpdate(ctx, '/timer_del ' + items[0]!.id));
    await handleUpdate(ctx, button('confirm|' + onlyNonce(ctx)));
    expect(await loadTimers(ctx)).toEqual([]);
  });

  it('reports errors to the chat', async () => {
    const ctx = makeCtx();
    await handleUpdate(ctx, textUpdate(ctx, '/timer_add 香港 stop 25:00'));
    expect(ctx.notifier.last.startsWith('操作未完成：时间格式应为 HH:MM')).toBe(true);
  });

  it('shows the pause tag in /list', async () => {
    const ctx = makeCtx();
    await setPaused(ctx, HK, true, 'test');
    await handleUpdate(ctx, textUpdate(ctx, '/list@my_bot'));
    expect(ctx.notifier.last).toContain('香港 (cn-hongkong) i-hk001 [暂停]');
  });

  it('offers a menu and status buttons', async () => {
    const ctx = makeCtx();
    await handleUpdate(ctx, textUpdate(ctx, '/status'));
    expect(ctx.notifier.sent.at(-1)!.keyboard?.map((row) => row[0]!.callback_data)).toEqual(['status|i-hk001', 'status|i-sh001']);
    await handleUpdate(ctx, button('status|' + HK));
    expect(ctx.notifier.last.startsWith('👤 香港')).toBe(true);
    expect(ctx.notifier.sent.at(-1)!.keyboard).toHaveLength(5);
  });
});

describe('control', () => {
  it('stop pauses first and powers off', async () => {
    const ctx = makeCtx();
    await executeControl(ctx, ctx.inst(HK), 'stop', 'tg:42');
    expect(ctx.cloud.powerCalls).toEqual([[HK, 'StopInstance']]);
    expect(await isPaused(ctx, HK)).toBe(true);
  });

  it('resume clears the pause without powering', async () => {
    const ctx = makeCtx();
    await executeControl(ctx, ctx.inst(HK), 'pause', 'test');
    await executeControl(ctx, ctx.inst(HK), 'resume', 'test');
    expect(await isPaused(ctx, HK)).toBe(false);
    expect(ctx.cloud.powerCalls).toEqual([]);
  });

  it('refuses to start over the limit', async () => {
    const ctx = makeCtx();
    ctx.cloud.traffic['cn-hongkong'] = 500;
    ctx.cloud.status[HK] = 'Stopped';
    await expect(executeControl(ctx, ctx.inst(HK), 'start_instance', 'test')).rejects.toThrow('阈值');
    expect(ctx.cloud.powerCalls).toEqual([]);
  });

  it('starts under the limit and unpauses', async () => {
    const ctx = makeCtx();
    await setPaused(ctx, HK, true, 'test');
    ctx.cloud.status[HK] = 'Stopped';
    await executeControl(ctx, ctx.inst(HK), 'start_instance', 'test');
    expect(ctx.cloud.powerCalls).toEqual([[HK, 'StartInstance']]);
    expect(await isPaused(ctx, HK)).toBe(false);
  });

  it('cannot resume an instance disabled in config', async () => {
    const raw = sample();
    raw.instances[0].enabled = false;
    const ctx = makeCtx(raw);
    for (const action of ['resume', 'start_instance']) {
      await expect(executeControl(ctx, ctx.inst(HK), action, 'test')).rejects.toThrow('enabled=false');
    }
    await executeControl(ctx, ctx.inst(HK), 'reboot', 'test');
    expect(ctx.cloud.powerCalls).toEqual([[HK, 'RebootInstance']]);
  });
});

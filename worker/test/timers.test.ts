import { describe, expect, it } from 'vitest';
import { isPaused } from '../src/context.ts';
import { UserError } from '../src/errors.ts';
import { formatDateTime, fromWall, nextDue, reportWindowDay } from '../src/time.ts';
import { addTimer, deleteTimer, LATE_LIMIT_MS, loadTimers, runDueTimers, saveTimers } from '../src/timers.ts';
import { HK, makeCtx, type TestCtx } from './helpers.ts';

const TZ = 'Asia/Shanghai';
/** Epoch ms of 2026-12-<day> hour:minute in Shanghai (UTC+8, no DST). */
const at = (hour: number, minute: number, day = 2) => Date.UTC(2026, 11, day, hour - 8, minute);

describe('time', () => {
  it('computes the next due time, rolling over to tomorrow', () => {
    expect(nextDue('08:00', TZ, at(7, 59))).toBe(at(8, 0));
    expect(nextDue('08:00', TZ, at(8, 0))).toBe(at(8, 0, 3));
    expect(nextDue('00:10', TZ, at(23, 30))).toBe(at(0, 10, 3));
  });

  it('respects the time zone', () => {
    const utcNow = Date.UTC(2026, 11, 2, 0, 30); // 08:30 in Shanghai
    expect(nextDue('09:00', TZ, utcNow)).toBe(at(9, 0));
  });

  it.each(['8:00', '24:00', '12:60', 'noon'])('rejects %s', (bad) => {
    expect(() => nextDue(bad, TZ, at(0, 0))).toThrow(UserError);
  });

  it('handles daylight saving time', () => {
    const ny = 'America/New_York';
    // 2026-03-08: clocks jump from 02:00 to 03:00 (EST -> EDT).
    const before = fromWall({ year: 2026, month: 3, day: 7, hour: 12, minute: 0, second: 0 }, ny);
    expect(new Date(before).toISOString()).toBe('2026-03-07T17:00:00.000Z');
    const due = nextDue('09:00', ny, before);
    expect(new Date(due).toISOString()).toBe('2026-03-08T13:00:00.000Z'); // 09:00 EDT
    expect(formatDateTime(due, ny)).toBe('2026-03-08 09:00:00');
  });

  it.each([
    ['09:00', at(8, 59), null],
    ['09:00', at(9, 0), '2026-12-02'],
    ['09:00', at(9, 10), '2026-12-02'],
    ['09:00', at(9, 11), null],
    ['23:55', at(0, 3, 3), '2026-12-02'], // window crosses midnight
  ] as const)('report window %s at %i', (reportTime, now, expected) => {
    expect(reportWindowDay(reportTime, now, TZ)).toBe(expected);
  });
});

async function forceDue(ctx: TestCtx, msAgo: number) {
  const items = await loadTimers(ctx);
  items[0]!.next_due = ctx.now() - msAgo;
  await saveTimers(ctx, items);
}

describe('timers', () => {
  it('rejects a duplicate slot and enforces the limit', async () => {
    const ctx = makeCtx();
    const inst = ctx.inst(HK);
    await addTimer(ctx, inst, 'stop', '23:00', 'test');
    await expect(addTimer(ctx, inst, 'start_instance', '23:00', 'test')).rejects.toThrow('已经有计划');
    await expect(addTimer(ctx, inst, 'start_instance', '08:00', 'test', 1)).rejects.toThrow('最多');
  });

  it('runs a due timer once and consumes it', async () => {
    const ctx = makeCtx();
    await addTimer(ctx, ctx.inst(HK), 'stop', '23:00', 'test');
    await forceDue(ctx, 10_000);
    await runDueTimers(ctx);
    expect(ctx.cloud.powerCalls).toEqual([[HK, 'StopInstance']]);
    expect(await isPaused(ctx, HK)).toBe(true);
    expect((await loadTimers(ctx))[0]!.next_due).toBeGreaterThan(ctx.now());
    expect(ctx.notifier.texts.some((t) => t.includes('定时计划') && t.includes('已处理'))).toBe(true);

    await runDueTimers(ctx);
    expect(ctx.cloud.powerCalls).toHaveLength(1);
  });

  it('skips a timer that is too late', async () => {
    const ctx = makeCtx();
    await addTimer(ctx, ctx.inst(HK), 'stop', '23:00', 'test');
    await forceDue(ctx, LATE_LIMIT_MS + 60_000);
    await runDueTimers(ctx);
    expect(ctx.cloud.powerCalls).toEqual([]);
    expect(ctx.notifier.texts.some((t) => t.includes('已错过超过 5 分钟'))).toBe(true);
    expect((await loadTimers(ctx))[0]!.next_due).toBeGreaterThan(ctx.now());
  });

  it('does not replay a failed timer', async () => {
    const ctx = makeCtx();
    await addTimer(ctx, ctx.inst(HK), 'start_instance', '08:00', 'test');
    ctx.cloud.traffic['cn-hongkong'] = 999;
    await forceDue(ctx, 5_000);
    await runDueTimers(ctx);
    expect(ctx.notifier.texts.some((t) => t.includes('执行失败') && t.includes('阈值'))).toBe(true);
    expect((await loadTimers(ctx))[0]!.next_due).toBeGreaterThan(ctx.now());
  });

  it('deletes timers', async () => {
    const ctx = makeCtx();
    const id = await addTimer(ctx, ctx.inst(HK), 'stop', '23:00', 'test');
    await deleteTimer(ctx, id);
    expect(await loadTimers(ctx)).toEqual([]);
    await expect(deleteTimer(ctx, id)).rejects.toThrow(UserError);
  });
});

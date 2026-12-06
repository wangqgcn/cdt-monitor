import { expect, it } from 'vitest';
import { setPaused } from '../src/context.ts';
import { ApiError } from '../src/errors.ts';
import { type MonitorEntry, runMonitor, START_RETRY_MS, STATE_KEY } from '../src/monitor.ts';
import { HK, makeCtx, sample, SH, type TestCtx } from './helpers.ts';

const state = (ctx: TestCtx) => ctx.store.data.get(STATE_KEY) as Record<string, MonitorEntry>;

it('stops a running instance over the limit', async () => {
  const ctx = makeCtx();
  ctx.cloud.traffic['cn-hongkong'] = 200;
  await runMonitor(ctx);
  expect(ctx.cloud.powerCalls).toEqual([[HK, 'StopInstance']]);
  expect(ctx.notifier.texts.some((t) => t.startsWith('🛑 香港'))).toBe(true);
});

it('leaves a stopped instance over the limit alone', async () => {
  const ctx = makeCtx();
  ctx.cloud.traffic['cn-hongkong'] = 200;
  ctx.cloud.status[HK] = 'Stopped';
  await runMonitor(ctx);
  expect(ctx.cloud.powerCalls).toEqual([]);
});

it('starts a stopped instance under the limit, then confirms it', async () => {
  const ctx = makeCtx();
  ctx.cloud.status[HK] = 'Stopped';
  await runMonitor(ctx);
  expect(ctx.cloud.powerCalls).toEqual([[HK, 'StartInstance']]);
  expect(state(ctx)[HK]!.start_pending).toBe(true);

  ctx.cloud.status[HK] = 'Running';
  await runMonitor(ctx);
  expect(ctx.notifier.texts).toContain('✅ 香港 已恢复运行');
  expect(state(ctx)[HK]!.start_pending).toBeUndefined();
});

it('backs off after repeated start failures', async () => {
  const ctx = makeCtx();
  ctx.cloud.status[HK] = 'Stopped';
  ctx.cloud.powerError = new ApiError('StartInstance: OperationDenied');
  for (let i = 0; i < 4; i++) await runMonitor(ctx);
  const starts = () => ctx.cloud.powerCalls.filter(([id, a]) => id === HK && a === 'StartInstance').length;
  expect(starts()).toBe(3);

  ctx.clock.now += START_RETRY_MS + 1000;
  await runMonitor(ctx);
  expect(starts()).toBe(4);
});

it('skips paused instances', async () => {
  const ctx = makeCtx();
  await setPaused(ctx, HK, true, 'test');
  ctx.cloud.traffic['cn-hongkong'] = 999;
  ctx.cloud.status[SH] = 'Stopped';
  await runMonitor(ctx);
  expect(ctx.cloud.powerCalls).toEqual([[SH, 'StartInstance']]);
});

it('skips instances disabled in config', async () => {
  const raw = sample();
  raw.instances[0].enabled = false;
  const ctx = makeCtx(raw);
  ctx.cloud.traffic['cn-hongkong'] = 999;
  await runMonitor(ctx);
  expect(ctx.cloud.powerCalls).toEqual([]);
});

it('never powers an instance whose region has no CDT data', async () => {
  const ctx = makeCtx();
  ctx.cloud.traffic = { 'cn-shanghai': 1 };
  ctx.cloud.status[HK] = 'Stopped';
  await runMonitor(ctx);
  expect(ctx.cloud.powerCalls.every(([id]) => id !== HK)).toBe(true);
  expect(state(ctx)[HK]!.check_failures).toBe(1);
});

it('alerts once after repeated failures, then reports recovery', async () => {
  const ctx = makeCtx();
  ctx.cloud.trafficError = new ApiError('ListCdtInternetTraffic: Throttling');
  for (let i = 0; i < 4; i++) {
    await runMonitor(ctx);
    ctx.clock.now += 120_000;
  }
  const alerts = ctx.notifier.texts.filter((t) => t.startsWith('🚨 香港'));
  expect(alerts).toHaveLength(1); // cooldown suppresses the 4th
  expect(alerts[0]).toContain('Throttling');

  ctx.cloud.trafficError = null;
  await runMonitor(ctx);
  expect(ctx.notifier.texts.some((t) => t.startsWith('✅ 监控恢复：香港'))).toBe(true);
  expect(state(ctx)[HK]!.check_failures).toBe(0);
});

it('prunes removed instances and does not rewrite unchanged state', async () => {
  const ctx = makeCtx();
  await ctx.store.put(STATE_KEY, { 'i-gone': { check_failures: 2 } });
  await runMonitor(ctx);
  expect(state(ctx)['i-gone']).toBeUndefined();

  let writes = 0;
  const put = ctx.store.put.bind(ctx.store);
  ctx.store.put = async (key, value) => { writes++; await put(key, value); };
  await runMonitor(ctx);
  expect(writes).toBe(0);
});

import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/errors.ts';
import { format2, moneyText, parseDecimal, sumMoney } from '../src/money.ts';
import { buildReport, MAX_ATTEMPTS, REPORT_KEY, scheduledReport, statusText } from '../src/report.ts';
import { HK, makeCtx } from './helpers.ts';

const at = (hour: number, minute: number, day = 2) => Date.UTC(2026, 11, day, hour - 8, minute);

describe('scheduledReport', () => {
  it('sends once per day inside the window', async () => {
    const ctx = makeCtx();
    let sends = 0;
    const send = async () => { sends++; };
    for (const now of [at(8, 30), at(9, 0), at(9, 1)]) {
      ctx.clock.now = now;
      await scheduledReport(ctx, send);
    }
    expect(sends).toBe(1);
    expect((ctx.store.data.get(REPORT_KEY) as { sent: boolean }).sent).toBe(true);
    ctx.clock.now = at(9, 0, 3);
    await scheduledReport(ctx, send);
    expect(sends).toBe(2);
  });

  it('gives up after three failures', async () => {
    const ctx = makeCtx();
    let sends = 0;
    const send = async () => { sends++; throw new ApiError('日报所有通知渠道发送失败'); };
    for (let minute = 0; minute < 6; minute++) {
      ctx.clock.now = at(9, minute);
      await scheduledReport(ctx, send).catch(() => undefined);
    }
    expect(sends).toBe(MAX_ATTEMPTS);
  });
});

it('builds a report even when every API fails', async () => {
  const ctx = makeCtx();
  ctx.cloud.failAll = new ApiError('x');
  const text = await buildReport(ctx);
  expect(text).toContain('香港');
  expect(text).toContain('上海');
  expect(text).toContain('账号 intl 当月总账单（税前）: 查询失败');
  expect(text).toContain('🖥 状态查询失败');
});

it('formats the status text', async () => {
  const ctx = makeCtx();
  ctx.cloud.describeInstance = async () => ({
    InstanceId: HK, Status: 'Running', Cpu: 2, Memory: 1024, PublicIpAddress: { IpAddress: ['1.2.3.4'] },
  });
  ctx.cloud.instanceBills = async () => [
    { InstanceID: HK, ProductCode: 'ecs', PretaxAmount: 1.005, Currency: 'USD' },
    { InstanceID: HK, ProductCode: 'ecs', PretaxAmount: '2.1', Currency: 'USD' },
    { InstanceID: 'i-other', ProductCode: 'ecs', PretaxAmount: 9, Currency: 'USD' },
  ];
  const text = await statusText(ctx, ctx.inst(HK), new Map());
  expect(text).toBe([
    '👤 香港',
    '⏱ 2026-12-02 10:00:00',
    '🖥 Running (2C1G)',
    '🌐 IP: 1.2.3.4',
    '📉 地域流量: 10.00 GiB (5.6%) / 阈值 180 GiB',
    '💰 ECS 当月账单（税前）: 3.10 USD',
    '💳 账号余额: 1234.56 USD',
  ].join('\n'));
});

describe('money', () => {
  it('sums exactly and rounds half to even', () => {
    expect(format2(parseDecimal('0.125'))).toBe('0.12');
    expect(format2(parseDecimal('0.135'))).toBe('0.14');
    expect(format2(parseDecimal('-0.001'))).toBe('0.00');
    expect(format2(parseDecimal('1e-2'))).toBe('0.01');
    expect(format2(parseDecimal('1,234.5', true))).toBe('1234.50');
    const items = Array.from({ length: 10 }, () => ({ PretaxAmount: 0.1, Currency: 'CNY' }));
    expect(moneyText(sumMoney(items))).toBe('1.00 CNY');
    expect(moneyText(new Map(), 'CNY')).toBe('0.00 CNY');
    expect(moneyText(sumMoney([{ PretaxAmount: 1, Currency: 'USD' }, { PretaxAmount: 2, Currency: 'CNY' }])))
      .toBe('2.00 CNY + 1.00 USD');
  });

  it('rejects malformed amounts', () => {
    expect(() => parseDecimal('abc')).toThrow(ApiError);
    expect(() => parseDecimal('')).toThrow(ApiError);
    expect(() => sumMoney([{ PretaxAmount: 1 }])).toThrow('账单缺少币种');
  });
});

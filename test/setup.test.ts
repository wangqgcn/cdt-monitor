import { describe, expect, it } from 'vitest';
import { webhookSecret } from '../src/notifier.ts';
import { coloName, parseTrace } from '../src/location.ts';
import { escapeHtml, handleSetup } from '../src/setup.ts';
import { sample } from './helpers.ts';

const TOKEN = '123456:TEST_token-value';
const CONFIG = JSON.stringify(sample());
const ORIGIN = 'https://cdt-monitor.example.workers.dev';

function post(token: string, origin = ORIGIN) {
  return new Request(`${origin}/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
}

function telegramStub() {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    const method = url.split('/').at(-1)!;
    calls.push({ method, body: JSON.parse(init.body as string) });
    const result = method === 'getWebhookInfo'
      ? { url: `${ORIGIN}/telegram`, pending_update_count: 2, last_error_message: '<b>old</b>' }
      : true;
    return new Response(JSON.stringify({ ok: true, result }));
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe('/setup', () => {
  it('shows the form without touching anything', async () => {
    const { fn, calls } = telegramStub();
    const res = await handleSetup(new Request(`${ORIGIN}/setup`), CONFIG, fn);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.text()).toContain('name="token" type="password"');
    expect(calls).toEqual([]);
  });

  it('rejects a wrong token', async () => {
    const { fn, calls } = telegramStub();
    const res = await handleSetup(post('123456:wrong'), CONFIG, fn);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('Bot Token 不正确');
    expect(calls).toEqual([]);
  });

  it('reports an invalid config without leaking secrets', async () => {
    const raw = sample();
    raw.instances[0].region = '<script>';
    const res = await handleSetup(post(TOKEN), JSON.stringify(raw), telegramStub().fn);
    expect(res.status).toBe(422);
    const html = await res.text();
    expect(html).toContain('instances[0].region 格式错误');
    expect(html).not.toContain('<script>');
    expect(html).not.toMatch(/SECRET|TEST_token/);
  });

  it('reports a missing CONFIG secret', async () => {
    const res = await handleSetup(post(TOKEN), undefined, telegramStub().fn);
    expect(res.status).toBe(422);
    expect(await res.text()).toContain('缺少 CONFIG secret');
  });

  it('requires https', async () => {
    const res = await handleSetup(post(TOKEN, 'http://localhost:8787'), CONFIG, telegramStub().fn);
    expect(res.status).toBe(400);
  });

  it('registers the webhook for this origin', async () => {
    const { fn, calls } = telegramStub();
    const res = await handleSetup(post(TOKEN), CONFIG, fn);
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.method)).toEqual(['setWebhook', 'setMyCommands', 'getWebhookInfo']);
    expect(calls[0]!.body).toMatchObject({
      url: `${ORIGIN}/telegram`,
      secret_token: await webhookSecret(TOKEN),
      max_connections: 1,
      allowed_updates: ['message', 'callback_query'],
    });
    const html = await res.text();
    expect(html).toContain('配置检查通过：2 个账号，2 个实例');
    expect(html).toContain('待处理 2 条');
    expect(html).toContain('&#60;b&#62;old&#60;/b&#62;');
    expect(html).not.toMatch(/SECRET|TEST_token/);
  });

  it('shows Telegram failures', async () => {
    const fn = (async () => new Response(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }),
      { status: 401 })) as unknown as typeof fetch;
    const res = await handleSetup(post(TOKEN), CONFIG, fn);
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('Telegram setWebhook 被拒绝（401 Unauthorized）');
  });

  it('shows where the Durable Object runs, only after the token check', async () => {
    let asked = 0;
    const locateFn = async () => { asked++; return { colo: 'NRT', country: 'JP', ip: '203.0.113.7' }; };
    expect((await handleSetup(post('123456:wrong'), CONFIG, telegramStub().fn, locateFn)).status).toBe(403);
    expect(asked).toBe(0);
    const html = await (await handleSetup(post(TOKEN), CONFIG, telegramStub().fn, locateFn)).text();
    expect(html).toContain('机房 <code>NRT（东京）</code>');
    expect(html).toContain('出口 IP <code>203.0.113.7</code>（JP）');
  });

  it('still succeeds when the location lookup fails', async () => {
    const locateFn = async () => { throw new TypeError('network'); };
    const res = await handleSetup(post(TOKEN), CONFIG, telegramStub().fn, locateFn);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('运行位置查询失败（TypeError）');
  });

  it('parses the trace endpoint', () => {
    const loc = parseTrace('fl=1\nh=www.cloudflare.com\nip=2001:db8::1\nts=1\ncolo=HKG\nloc=HK\ntls=TLSv1.3\n');
    expect(loc).toEqual({ colo: 'HKG', country: 'HK', ip: '2001:db8::1' });
    expect(coloName('HKG')).toBe('HKG（香港）');
    expect(coloName('XYZ')).toBe('XYZ');
  });

  it('escapes HTML', () => {
    expect(escapeHtml(`<a href="x">'&`)).toBe('&#60;a href=&#34;x&#34;&#62;&#39;&#38;');
  });
});

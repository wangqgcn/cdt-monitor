import type { Cloud, EcsInstance, PowerAction } from '../src/aliyun.ts';
import { type Config, getInstance, type Instance, parseConfig } from '../src/config.ts';
import type { Ctx } from '../src/context.ts';
import { createLogger } from '../src/log.ts';
import type { Keyboard, Notifier } from '../src/notifier.ts';
import { MemoryStore, Mutex } from '../src/store.ts';

export const HK = 'i-hk001';
export const SH = 'i-sh001';
export const ADMIN = 42;
export const CHAT = -100123;

export function sample(): Record<string, any> {
  return {
    telegram: { bot_token: '123456:TEST_token-value', chat_id: CHAT, admin_users: [ADMIN] },
    bark: { url: '' },
    settings: { timezone: 'Asia/Shanghai', monitor_interval_seconds: 120, report_time: '09:00', log_level: 'INFO' },
    accounts: {
      intl: { access_key_id: 'AKID-INTL', access_key_secret: 'SECRET-INTL', site: 'international' },
      cn: { access_key_id: 'AKID-CN', access_key_secret: 'SECRET-CN', site: 'china' },
    },
    instances: [
      { name: '香港', account: 'intl', region: 'cn-hongkong', instance_id: HK, traffic_limit_gib: 180, enabled: true },
      { name: '上海', account: 'cn', region: 'cn-shanghai', instance_id: SH, traffic_limit_gib: 18, enabled: true },
    ],
  };
}

export class FakeCloud implements Cloud {
  traffic: Record<string, number> = { 'cn-hongkong': 10, 'cn-shanghai': 1 };
  status: Record<string, string | undefined> = { [HK]: 'Running', [SH]: 'Running' };
  powerCalls: [string, PowerAction][] = [];
  powerError: Error | null = null;
  trafficError: Error | null = null;
  failAll: Error | null = null;

  async trafficByRegion() {
    if (this.failAll ?? this.trafficError) throw this.failAll ?? this.trafficError;
    return { ...this.traffic };
  }

  async describeInstance(inst: Instance): Promise<EcsInstance | null> {
    if (this.failAll) throw this.failAll;
    const status = this.status[inst.instanceId];
    return status === undefined ? null : { InstanceId: inst.instanceId, Status: status };
  }

  async power(inst: Instance, action: PowerAction) {
    this.powerCalls.push([inst.instanceId, action]);
    if (this.powerError) throw this.powerError;
  }

  async billApi(): Promise<Record<string, unknown>> {
    if (this.failAll) throw this.failAll;
    return { AvailableAmount: '1,234.565', Currency: 'USD', Items: { Item: [] } };
  }

  async instanceBills(): Promise<Record<string, unknown>[]> {
    if (this.failAll) throw this.failAll;
    return [];
  }
}

export interface Sent {
  text: string;
  chat?: number;
  keyboard?: Keyboard;
}

export class RecordingNotifier implements Notifier {
  sent: Sent[] = [];
  calls: [string, Record<string, unknown>][] = [];

  get texts(): string[] {
    return this.sent.map((s) => s.text);
  }

  get last(): string {
    return this.sent.at(-1)?.text ?? '';
  }

  async tg(method: string, payload: Record<string, unknown>) {
    this.calls.push([method, payload]);
    return null;
  }

  async send(text: string, chat?: number, keyboard?: Keyboard) {
    this.sent.push({ text, chat, keyboard });
  }

  async notify(text: string) {
    this.sent.push({ text });
    return true;
  }
}

export interface TestCtx extends Ctx {
  cloud: FakeCloud;
  notifier: RecordingNotifier;
  store: MemoryStore;
  clock: { now: number };
  inst(id: string): Instance;
}

/** 2026-12-02 10:00 Asia/Shanghai */
export const T0 = Date.UTC(2026, 11, 2, 2, 0, 0);

export function makeCtx(raw: Record<string, any> = sample(), store = new MemoryStore()): TestCtx {
  const cfg: Config = parseConfig(raw);
  const clock = { now: T0 };
  const log = createLogger('ERROR');
  return {
    cfg, store, log, clock,
    cloud: new FakeCloud(),
    notifier: new RecordingNotifier(),
    actions: new Mutex(),
    now: () => clock.now,
    inst(id: string) {
      const inst = getInstance(cfg, id);
      if (!inst) throw new Error('no such instance ' + id);
      return inst;
    },
  };
}

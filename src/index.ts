/**
 * Worker entry point.
 *
 *   scheduled (cron, every minute)  -> CdtMonitor.runTimers / runMonitor / runReport
 *   POST /telegram (Telegram webhook, secret header checked) -> CdtMonitor.handleUpdate
 *   GET|POST /setup (browser setup: validate CONFIG, register the webhook); / redirects there
 *
 * All state and all work live in a single Durable Object instance (OBJECT_NAME), which serializes
 * control actions and keeps the Worker itself well under the free plan's 10 ms CPU limit.
 */
import { DurableObject } from 'cloudflare:workers';
import { createCloud } from './aliyun.ts';
import { type TgUpdate, handleUpdate, UPDATE_KEY } from './bot.ts';
import { botId, type Config, loadConfig } from './config.ts';
import type { Ctx } from './context.ts';
import { safeError } from './errors.ts';
import { type Location, locate } from './location.ts';
import { createLogger } from './log.ts';
import { runMonitor } from './monitor.ts';
import { createNotifier, safeEqual, webhookSecret } from './notifier.ts';
import { scheduledReport } from './report.ts';
import { handleSetup, SETUP_PATH } from './setup.ts';
import { Mutex, type Store } from './store.ts';
import { runDueTimers } from './timers.ts';
import { WEBHOOK_PATH } from './webhook.ts';

export interface Env {
  MONITOR: DurableObjectNamespace<CdtMonitor>;
  /** config.json contents, uploaded with `npm run push-config -- config.json`. */
  CONFIG: string;
}

/**
 * The single object holding all state, created in Asia-Pacific (close to Alibaba Cloud).
 * Earlier versions used LEGACY_OBJECT_NAME without a location hint; an existing object never
 * moves, so the new one copies the old one's state once, on first start.
 */
const OBJECT_NAME = 'apac';
const LEGACY_OBJECT_NAME = 'main';
const MIGRATED_KEY = 'migrated_from';
const LEGACY_PURGED_KEY = 'legacy_purged';
/** Wait this long after the migration before emptying the old object (lets a rollout finish). */
const LEGACY_PURGE_DELAY_MS = 10 * 60_000;
const NEXT_MONITOR_KEY = 'next_monitor';
/** Cron fires at roughly :00 of each minute; tolerate jitter so a 120 s interval stays 120 s. */
const SCHEDULE_SLACK_MS = 30_000;
const MAX_BODY_BYTES = 1 << 20;

let cachedConfig: { text: string; cfg: Config } | undefined;

function config(env: Env): Config {
  if (cachedConfig?.text !== env.CONFIG) cachedConfig = { text: env.CONFIG, cfg: loadConfig(env.CONFIG) };
  return cachedConfig.cfg;
}

export class CdtMonitor extends DurableObject<Env> {
  private readonly actions = new Mutex();
  private readonly running = new Set<string>();
  private legacyPurged = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Nothing else runs until the state is in place: without the pause flags a patrol could
    // start an instance that was stopped on purpose. A failure here is retried on the next event.
    void ctx.blockConcurrencyWhile(() => this.migrateLegacyState());
  }

  private async migrateLegacyState(): Promise<void> {
    const { MONITOR } = this.env;
    if (!this.ctx.id.equals(MONITOR.idFromName(OBJECT_NAME))) return;
    if ((await this.ctx.storage.get(MIGRATED_KEY)) !== undefined) return;
    const legacy = MONITOR.get(MONITOR.idFromName(LEGACY_OBJECT_NAME));
    const state = (await legacy.exportState()) as Record<string, unknown>;
    // The old object is left untouched: a Worker version still rolling out may use it briefly.
    await this.ctx.storage.put({
      ...state,
      [MIGRATED_KEY]: { from: LEGACY_OBJECT_NAME, at: new Date().toISOString(), keys: Object.keys(state).sort() },
    });
    console.info(`已从旧对象迁移状态：${Object.keys(state).length} 项`);
  }

  /** All stored state, for the one-time move to the Asia-Pacific object. */
  async exportState(): Promise<Record<string, unknown>> {
    return Object.fromEntries(await this.ctx.storage.list());
  }

  /** Empty this (old) object's storage; an object without storage no longer exists. */
  async purgeState(): Promise<void> {
    if (this.ctx.id.equals(this.env.MONITOR.idFromName(OBJECT_NAME))) throw new Error('refusing to purge the live object');
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** Once the migration is safely in the past, delete the old object's copy of the state. */
  private async purgeLegacyIfDue(): Promise<void> {
    if (this.legacyPurged) return;
    const storage = this.ctx.storage;
    if ((await storage.get(LEGACY_PURGED_KEY)) !== undefined) {
      this.legacyPurged = true;
      return;
    }
    const migrated = await storage.get<{ at?: string }>(MIGRATED_KEY);
    const at = Date.parse(migrated?.at ?? '');
    if (!Number.isFinite(at) || Date.now() - at < LEGACY_PURGE_DELAY_MS) return;
    const { MONITOR } = this.env;
    await MONITOR.get(MONITOR.idFromName(LEGACY_OBJECT_NAME)).purgeState();
    await storage.put(LEGACY_PURGED_KEY, { at: new Date().toISOString() });
    this.legacyPurged = true;
    console.info(`已删除旧对象 ${LEGACY_OBJECT_NAME} 的全部存储`);
  }

  private context(): Ctx {
    const cfg = config(this.env);
    const log = createLogger(cfg.settings.logLevel);
    const storage = this.ctx.storage;
    const store: Store = {
      get: (key) => storage.get(key),
      put: (key, value) => storage.put(key, value),
      delete: async (key) => { await storage.delete(key); },
    };
    return {
      cfg, store, log, actions: this.actions,
      cloud: createCloud(),
      notifier: createNotifier(cfg, log),
      now: () => Date.now(),
    };
  }

  /** Run job unless the previous run of the same job is still going. */
  private async exclusive(name: string, job: (ctx: Ctx) => Promise<void>): Promise<void> {
    if (this.running.has(name)) {
      console.info(`${name} 上一轮仍在执行，跳过`);
      return;
    }
    this.running.add(name);
    try {
      await job(this.context());
    } catch (error) {
      console.error(`${name} 执行失败：${safeError(error)}`);
    } finally {
      this.running.delete(name);
    }
  }

  async runTimers(): Promise<void> {
    await this.exclusive('timers', runDueTimers);
    try {
      await this.purgeLegacyIfDue();
    } catch (error) {
      console.warn(`删除旧对象失败，下一分钟重试：${safeError(error)}`);
    }
  }

  async runMonitor(force = false): Promise<void> {
    await this.exclusive('monitor', async (ctx) => {
      const now = ctx.now();
      const next = await ctx.store.get<number>(NEXT_MONITOR_KEY);
      if (!force && typeof next === 'number' && now + SCHEDULE_SLACK_MS < next) return;
      // Book the next run first, so a failing patrol is not retried every minute.
      await ctx.store.put(NEXT_MONITOR_KEY, now + ctx.cfg.settings.monitorIntervalSeconds * 1000);
      await runMonitor(ctx);
    });
  }

  async runReport(): Promise<void> {
    await this.exclusive('report', (ctx) => scheduledReport(ctx));
  }

  /** Data center and current egress IP of this object (for the /setup page). */
  async location(): Promise<Location> {
    return locate();
  }

  async handleUpdate(update: TgUpdate): Promise<void> {
    try {
      const ctx = this.context();
      // Persist the update id first: a redelivered update never replays a power command.
      // (Storage calls hold the input gate, so this read-then-write cannot interleave.)
      const id = update.update_id;
      if (typeof id !== 'number') return;
      const bot = botId(ctx.cfg);
      const last = await ctx.store.get<{ bot: string; id: number }>(UPDATE_KEY);
      if (last?.bot === bot && id <= last.id) return;
      await ctx.store.put(UPDATE_KEY, { bot, id });
      await handleUpdate(ctx, update);
    } catch (error) {
      console.error(`处理 Telegram 更新失败：${safeError(error)}`);
    }
  }
}

/** The location hint only matters when the object is first created. */
function stub(env: Env) {
  return env.MONITOR.get(env.MONITOR.idFromName(OBJECT_NAME), { locationHint: 'apac' });
}

export default {
  async scheduled(_controller, env, ctx) {
    const monitor = stub(env);
    // Separate calls: each Durable Object request gets its own subrequest budget.
    ctx.waitUntil(Promise.allSettled([monitor.runTimers(), monitor.runMonitor(), monitor.runReport()]));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === SETUP_PATH) return handleSetup(request, env.CONFIG, fetch, () => stub(env).location());
    if (url.pathname === '/') return Response.redirect(new URL(SETUP_PATH, url).toString(), 302);
    if (url.pathname !== WEBHOOK_PATH) return new Response('Not Found', { status: 404 });
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    let cfg: Config;
    try {
      cfg = config(env);
    } catch (error) {
      console.error(`配置无效：${safeError(error)}`);
      return new Response('Service Unavailable', { status: 503 });
    }
    const given = request.headers.get('X-Telegram-Bot-Api-Secret-Token') ?? '';
    if (!safeEqual(given, await webhookSecret(cfg.botToken))) return new Response('Forbidden', { status: 403 });
    const body = await request.text();
    if (body.length > MAX_BODY_BYTES) return new Response('Payload Too Large', { status: 413 });
    let update: TgUpdate;
    try {
      update = JSON.parse(body) as TgUpdate;
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    // Always 200 once accepted: Telegram would otherwise redeliver, and the update id is
    // already recorded, so a retry could only be dropped anyway.
    try {
      await stub(env).handleUpdate(update);
    } catch (error) {
      console.error(`处理 Telegram 更新失败：${safeError(error)}`);
    }
    return new Response('ok');
  },
} satisfies ExportedHandler<Env>;

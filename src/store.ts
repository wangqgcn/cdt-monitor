/**
 * Runtime state, kept in the Durable Object's storage (one JSON value per key):
 *   instances   pause flags set by /pause, /stop and stop timers
 *   timers      daily start/stop plans
 *   monitor     per-instance patrol state (failure counters, alert cooldowns)
 *   report      daily report send status
 *   pending     confirmations waiting for a button click
 *   tg_update   last processed Telegram update_id
 *   next_monitor  epoch ms of the next patrol
 */

export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

/** In-memory store for tests and local tooling. */
export class MemoryStore implements Store {
  readonly data = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    const value = this.data.get(key);
    return value === undefined ? undefined : (structuredClone(value) as T);
  }

  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Serializes control actions. The Durable Object runs one event at a time, but other events
 * interleave at every `await fetch`, so the patrol, timers and confirmed bot actions take this
 * lock to keep a stale patrol from undoing a manual pause or stop.
 */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  private held = false;

  get locked(): boolean {
    return this.held;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    this.held = true;
    try {
      return await fn();
    } finally {
      this.held = false;
      release();
    }
  }
}

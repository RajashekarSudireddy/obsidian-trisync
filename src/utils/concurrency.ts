/** Concurrency primitives: TaskPool, deadlock-free KeyedMutex, withRetry, KeyedDebouncer, UUID. */

export class TaskPool {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly concurrency = 8) {
    if (concurrency < 1) throw new Error('TaskPool concurrency must be >= 1');
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }

  runAll<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    return Promise.all(items.map((item, idx) => this.run(() => fn(item, idx))));
  }
}

export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async runExclusive<T>(keys: string | string[], fn: () => Promise<T>): Promise<T> {
    const sorted = Array.isArray(keys) ? Array.from(new Set(keys)).sort() : [keys];
    if (sorted.length === 0) return fn();

    const acquire = async (idx: number): Promise<T> => {
      if (idx >= sorted.length) return fn();
      const key = sorted[idx];
      const prev = this.tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const tail = prev.then(() => new Promise<void>((r) => { release = r; }));
      this.tails.set(key, tail);
      await prev;
      try {
        return await acquire(idx + 1);
      } finally {
        release();
        if (this.tails.get(key) === tail) this.tails.delete(key);
      }
    };
    return acquire(0);
  }
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  shouldRetry?: (err: unknown, attempt: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

export interface RetryableErrorShape {
  status?: number;
  retryAfterMs?: number;
  code?: string;
  message?: string;
  nonRetryable?: boolean;
}

const TRANSIENT_RE = /network|timeout|econnreset|enotfound|fetch|socket|offline/i;
const RATE_LIMIT_RE = /rate ?limit|userratelimitexceeded|quota/i;

export function defaultShouldRetry(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as RetryableErrorShape;
  if (e.nonRetryable) return false;
  if (typeof e.status === 'number') {
    return e.status === 429 || (e.status >= 500 && e.status < 600) || (e.status === 403 && RATE_LIMIT_RE.test(e.message ?? ''));
  }
  return TRANSIENT_RE.test(e.message ?? '');
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const { maxAttempts = 4, baseDelayMs = 250, maxDelayMs = 10_000, shouldRetry = defaultShouldRetry, sleep = defaultSleep } = options;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt >= maxAttempts || !shouldRetry(err, attempt)) throw err;
      const retryAfter = err && typeof err === 'object' ? (err as RetryableErrorShape).retryAfterMs : undefined;
      const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = typeof retryAfter === 'number'
        ? Math.min(maxDelayMs, Math.max(0, retryAfter))
        : Math.floor(exp * (0.5 + Math.random() * 0.5));
      await sleep(delayMs);
    }
  }
  throw lastError;
}

export class KeyedDebouncer {
  private readonly pending = new Map<string, { timer: ReturnType<typeof setTimeout>; fn: () => Promise<void> | void }>();
  private readonly inflight = new Set<Promise<void>>();

  constructor(private defaultDelayMs = 800) {}

  setDefaultDelay(delayMs: number): void {
    this.defaultDelayMs = Math.max(0, delayMs);
  }

  schedule(key: string, fn: () => Promise<void> | void, delayMs?: number): void {
    const existing = this.pending.get(key);
    if (existing) clearTimeout(existing.timer);
    const wait = delayMs ?? this.defaultDelayMs;
    if (wait <= 0) {
      this.pending.delete(key);
      void this.invoke(fn);
      return;
    }
    this.pending.set(key, {
      timer: setTimeout(() => { this.pending.delete(key); void this.invoke(fn); }, wait),
      fn,
    });
  }

  cancel(key: string): void {
    const existing = this.pending.get(key);
    if (existing) { clearTimeout(existing.timer); this.pending.delete(key); }
  }

  async flush(key: string): Promise<void> {
    const existing = this.pending.get(key);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.pending.delete(key);
    await this.invoke(existing.fn);
  }

  async flushAll(): Promise<void> {
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    const tasks = entries.map((e) => { clearTimeout(e.timer); return this.invoke(e.fn); });
    await Promise.all([...tasks, ...this.inflight]);
  }

  clear(): void {
    for (const e of this.pending.values()) clearTimeout(e.timer);
    this.pending.clear();
  }

  size(): number {
    return this.pending.size;
  }

  private invoke(fn: () => Promise<void> | void): Promise<void> {
    const p = Promise.resolve().then(fn).catch(() => {});
    this.inflight.add(p);
    p.finally(() => this.inflight.delete(p));
    return p;
  }
}

export function generateUuid(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const b = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

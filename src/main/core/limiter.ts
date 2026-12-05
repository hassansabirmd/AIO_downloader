/**
 * Token-bucket rate limiter measured in bytes per second.
 * `take(n)` resolves once the caller is allowed to have consumed n bytes; the bucket may go
 * into debt so arbitrarily large chunks are handled without splitting them.
 */
export class RateLimiter {
  private rate = 0;
  private tokens = 0;
  private last = Date.now();

  constructor(bytesPerSecond = 0) {
    this.setRate(bytesPerSecond);
  }

  get bytesPerSecond(): number {
    return this.rate;
  }

  setRate(bytesPerSecond: number): void {
    this.refill();
    this.rate = Math.max(0, bytesPerSecond || 0);
    // Do not carry a large debt or surplus across a rate change.
    this.tokens = Math.max(Math.min(this.tokens, this.burst()), -this.rate);
  }

  private burst(): number {
    return Math.max(this.rate / 4, 16 * 1024);
  }

  private refill(): void {
    const now = Date.now();
    if (this.rate > 0) {
      this.tokens = Math.min(this.burst(), this.tokens + ((now - this.last) / 1000) * this.rate);
    }
    this.last = now;
  }

  /** Returns the delay in milliseconds the caller has to wait after consuming n bytes. */
  consume(n: number): number {
    if (this.rate <= 0) return 0;
    this.refill();
    this.tokens -= n;
    return this.tokens >= 0 ? 0 : Math.ceil((-this.tokens / this.rate) * 1000);
  }

  async take(n: number, signal?: AbortSignal): Promise<void> {
    const wait = this.consume(n);
    if (wait > 0) await sleep(wait, signal);
  }
}

/** Applies several limiters (global, per task) to the same byte stream. */
export class LimiterChain {
  constructor(private readonly limiters: (RateLimiter | null | undefined)[]) {}

  async take(n: number, signal?: AbortSignal): Promise<void> {
    let wait = 0;
    for (const l of this.limiters) if (l) wait = Math.max(wait, l.consume(n));
    if (wait > 0) await sleep(wait, signal);
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class AbortError extends Error {
  constructor(message = 'Aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

export function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new AbortError(typeof reason === 'string' ? reason : 'Aborted');
}

export function isAbort(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string };
  return e.name === 'AbortError' || e.code === 'ABORT_ERR' || e.code === 'UND_ERR_ABORTED';
}

/** Rolling speed meter: bytes/second averaged over a short window. */
export class SpeedMeter {
  private samples: { t: number; n: number }[] = [];
  private total = 0;

  constructor(private readonly windowMs = 3000) {}

  add(n: number): void {
    const now = Date.now();
    const last = this.samples[this.samples.length - 1];
    if (last && now - last.t < 100) last.n += n;
    else this.samples.push({ t: now, n });
    this.total += n;
    this.trim(now);
  }

  private trim(now: number): void {
    while (this.samples.length && now - this.samples[0].t > this.windowMs) {
      this.total -= this.samples[0].n;
      this.samples.shift();
    }
  }

  get speed(): number {
    const now = Date.now();
    this.trim(now);
    if (!this.samples.length) return 0;
    const span = Math.max(now - this.samples[0].t, 500);
    return Math.round((this.total / span) * 1000);
  }

  reset(): void {
    this.samples = [];
    this.total = 0;
  }
}

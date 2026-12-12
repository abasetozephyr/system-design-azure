import { Rng } from './rng';

/**
 * Token bucket with lazy refill: the TS twin of the Java `TokenBucket` in
 * internals.md §8. No timer thread — tokens are computed from elapsed
 * sim-time on each take, which is exactly O(1) and drift-free.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefillSec: number;
  readonly ratePerSec: number;
  readonly burst: number;

  constructor(ratePerSec: number, burst: number, nowSec = 0) {
    this.ratePerSec = ratePerSec;
    this.burst = burst;
    this.tokens = burst;
    this.lastRefillSec = nowSec;
  }

  private refill(nowSec: number): void {
    const elapsed = Math.max(0, nowSec - this.lastRefillSec);
    this.tokens = Math.min(this.burst, this.tokens + elapsed * this.ratePerSec);
    this.lastRefillSec = nowSec;
  }

  /** Seconds until `n` tokens are available (0 if they are available now). */
  waitSec(nowSec: number, n = 1): number {
    this.refill(nowSec);
    if (this.tokens >= n) return 0;
    return (n - this.tokens) / this.ratePerSec;
  }

  tryTake(nowSec: number, n = 1): boolean {
    this.refill(nowSec);
    if (this.tokens >= n) {
      this.tokens -= n;
      return true;
    }
    return false;
  }

  available(nowSec: number): number {
    this.refill(nowSec);
    return this.tokens;
  }
}

export type BreakerState = 'closed' | 'open' | 'half-open';

/**
 * Circuit breaker: after `failureThreshold` consecutive failures the breaker
 * opens for `resetTimeoutSec`, then admits a single probe (half-open).
 * Success closes it; failure re-opens. internals.md §8.
 */
export class CircuitBreaker {
  private consecutiveFailures = 0;
  private openedAtSec: number | null = null;
  private probeInFlight = false;
  readonly failureThreshold: number;
  readonly resetTimeoutSec: number;

  constructor(failureThreshold = 5, resetTimeoutSec = 30) {
    this.failureThreshold = failureThreshold;
    this.resetTimeoutSec = resetTimeoutSec;
  }

  state(nowSec: number): BreakerState {
    if (this.openedAtSec === null) return 'closed';
    return nowSec - this.openedAtSec >= this.resetTimeoutSec ? 'half-open' : 'open';
  }

  allow(nowSec: number): boolean {
    const state = this.state(nowSec);
    if (state === 'closed') return true;
    if (state === 'open') return false;
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openedAtSec = null;
    this.probeInFlight = false;
  }

  /** A half-open probe that never reached the provider (quota) frees the slot. */
  recordSuccessProbeRelease(): void {
    this.probeInFlight = false;
  }

  recordFailure(nowSec: number): void {
    this.probeInFlight = false;
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold || this.openedAtSec !== null) {
      this.openedAtSec = nowSec;
    }
  }
}

export type ProviderAttempt = 'ok' | 'failed' | 'rate-limited' | 'circuit-open';

/** One channel's provider: a quota bucket in front of a circuit breaker. */
export class Provider {
  readonly bucket: TokenBucket;
  readonly breaker: CircuitBreaker;
  failureRate: number;
  sent = 0;
  failed = 0;
  throttled = 0;

  constructor(ratePerSec: number, burst: number, failureRate = 0, nowSec = 0) {
    this.bucket = new TokenBucket(ratePerSec, burst, nowSec);
    this.breaker = new CircuitBreaker(5, 30);
    this.failureRate = failureRate;
  }

  attempt(nowSec: number, rng: Rng): ProviderAttempt {
    if (!this.breaker.allow(nowSec)) {
      this.throttled += 1;
      return 'circuit-open';
    }
    if (!this.bucket.tryTake(nowSec)) {
      this.throttled += 1;
      // A throttled probe never happened; release the half-open slot.
      this.breaker.recordSuccessProbeRelease();
      return 'rate-limited';
    }
    if (rng.float() < this.failureRate) {
      this.failed += 1;
      this.breaker.recordFailure(nowSec);
      return 'failed';
    }
    this.sent += 1;
    this.breaker.recordSuccess();
    return 'ok';
  }
}

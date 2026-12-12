import { BloomFilter, DedupStore } from './dedup';
import { FanoutStrategy, SocialGraph, fanoutPost } from './fanout';
import { evaluatePrefs } from './prefs';
import { Provider } from './providers';
import { PriorityDelayQueue } from './queue';
import { backoffDelay } from './retry';
import { Rng } from './rng';
import {
  Channel,
  Delivery,
  NotificationEvent,
  PipelineConfig,
  DEFAULT_PIPELINE_CONFIG,
  User,
} from './types';

export interface SubmitOptions {
  strategy?: FanoutStrategy;
  celebrityThreshold?: number;
}

export interface SubmitResult {
  accepted: boolean;
  duplicate: boolean;
  deliveries: Delivery[];
  writes: number;
}

export interface LogEntry {
  atSec: number;
  message: string;
}

/**
 * The send pipeline, exactly as system-design.md §§4 and 7 describe it:
 * event -> dedup -> fan-out -> prefs gate -> priority/delay queue ->
 * provider (quota + breaker) -> receipt, with backoff retries and a DLQ.
 * All time is sim-time in seconds; `advance()` moves the fake clock.
 */
export class NotificationPipeline {
  readonly users = new Map<number, User>();
  readonly graph?: SocialGraph;
  readonly dedup: DedupStore;
  readonly bloom = new BloomFilter();
  readonly queue = new PriorityDelayQueue();
  readonly providers: Record<Channel, Provider>;
  readonly config: PipelineConfig;
  readonly rng: Rng;
  readonly log: LogEntry[] = [];
  private readonly ledger = new Map<string, Delivery>();
  nowSec = 0;

  constructor(opts: {
    users: User[];
    graph?: SocialGraph;
    config?: Partial<PipelineConfig>;
    seed?: number;
    dedupCapacity?: number;
    /** Sim-clock seconds the pipeline starts at. Labs start at noon UTC (43200). */
    startSec?: number;
  }) {
    for (const user of opts.users) this.users.set(user.id, user);
    this.graph = opts.graph;
    this.config = { ...DEFAULT_PIPELINE_CONFIG, ...opts.config };
    this.rng = new Rng(opts.seed ?? 42);
    this.nowSec = opts.startSec ?? 0;
    this.dedup = new DedupStore(opts.dedupCapacity ?? 10_000);
    this.providers = {} as Record<Channel, Provider>;
    for (const channel of Object.keys(this.config.providerRatePerSec) as Channel[]) {
      this.providers[channel] = new Provider(
        this.config.providerRatePerSec[channel],
        this.config.providerBurst[channel],
        this.config.failureRate,
        this.nowSec,
      );
    }
  }

  get deliveries(): Delivery[] {
    return [...this.ledger.values()];
  }

  deliveryFor(key: string): Delivery | undefined {
    return this.ledger.get(key);
  }

  private record(message: string): void {
    this.log.push({ atSec: this.nowSec, message });
  }

  submit(event: NotificationEvent, opts: SubmitOptions = {}): SubmitResult {
    // Event-level idempotency: the same key twice is one notification.
    if (!this.dedup.checkAndAdd(event.idempotencyKey)) {
      this.record(`duplicate event suppressed: ${event.idempotencyKey}`);
      return { accepted: false, duplicate: true, deliveries: [], writes: 0 };
    }
    this.bloom.add(event.idempotencyKey);

    let recipientIds: number[] = [];
    let writes = 0;
    if (event.kind === 'post') {
      if (event.authorId === undefined || !this.graph) {
        throw new Error('post events need authorId and a social graph');
      }
      const result = fanoutPost(
        this.graph,
        event.authorId,
        opts.strategy ?? 'hybrid',
        opts.celebrityThreshold ?? 1_000,
      );
      recipientIds = result.recipientIds;
      writes = result.writes;
      this.record(
        `post by u${event.authorId}: ${opts.strategy ?? 'hybrid'} fan-out -> ${recipientIds.length} recipients, ${writes} inbox writes`,
      );
    } else {
      recipientIds = event.recipientIds ?? [];
    }

    const deliveries: Delivery[] = [];
    for (const userId of recipientIds) {
      const user = this.users.get(userId);
      if (!user) continue;
      for (const channel of event.channels) {
        const key = `${event.idempotencyKey}|${userId}|${channel}`;
        // Per-delivery dedup is the backstop behind the event-level check.
        if (this.ledger.has(key)) continue;
        const delivery: Delivery = {
          key,
          eventKey: event.idempotencyKey,
          userId,
          channel,
          priority: event.priority,
          status: 'queued',
          attempts: 0,
          countedTowardCap: false,
          enqueuedAt: this.nowSec,
          nextAttemptAt: this.nowSec,
          history: [`accepted at t=${this.nowSec}s (${event.priority} via ${channel})`],
        };
        this.ledger.set(key, delivery);
        deliveries.push(delivery);

        const verdict = evaluatePrefs(user, channel, event.priority, this.nowSec);
        if (!verdict.allowed && verdict.kind === 'suppressed') {
          delivery.status = 'suppressed';
          delivery.suppressReason = verdict.reason;
          delivery.history.push(`suppressed: ${verdict.reason}`);
        } else if (!verdict.allowed && verdict.kind === 'scheduled') {
          delivery.history.push(`deferred: ${verdict.reason} until t=${verdict.atSec}s`);
          this.queue.schedule(delivery, verdict.atSec);
        } else {
          if (event.priority !== 'P0') {
            user.prefs.sentToday += 1;
            delivery.countedTowardCap = true;
          }
          this.queue.enqueue(delivery);
        }
      }
    }
    this.record(
      `submitted "${event.title}" -> ${deliveries.length} deliveries (${event.priority})`,
    );
    return { accepted: true, duplicate: false, deliveries, writes };
  }

  /** Process every ready delivery at the current sim-time. */
  process(): void {
    for (;;) {
      const delivery = this.queue.peekReady(this.nowSec);
      if (!delivery) return;
      this.queue.popReady(this.nowSec);
      if (this.attempt(delivery)) {
        // delivered / suppressed / dlq: loop continues with the next lane head
      }
    }
  }

  /** Returns true when the delivery is finished (no requeue). */
  private attempt(delivery: Delivery): boolean {
    const user = this.users.get(delivery.userId);
    if (!user) return true;
    // Re-check prefs at send time: quiet hours / caps may have changed
    // while this delivery waited in a lane or a retry slot.
    if (delivery.priority !== 'P0') {
      const verdict = evaluatePrefs(user, delivery.channel, delivery.priority, this.nowSec);
      if (!verdict.allowed && verdict.kind === 'suppressed') {
        if (verdict.reason.startsWith('opted out')) {
          delivery.status = 'suppressed';
          delivery.suppressReason = verdict.reason;
          delivery.history.push(`suppressed at send: ${verdict.reason}`);
          return true;
        }
        // Cap reached. A delivery that already reserved its slot at submit
        // time proceeds; one deferred by quiet hours must take a free slot.
        if (!delivery.countedTowardCap) {
          delivery.status = 'suppressed';
          delivery.suppressReason = verdict.reason;
          delivery.history.push(`suppressed at send: ${verdict.reason}`);
          return true;
        }
      } else if (!verdict.allowed && verdict.kind === 'scheduled') {
        delivery.history.push('re-deferred into quiet hours at send');
        this.queue.schedule(delivery, verdict.atSec);
        return true;
      } else if (!delivery.countedTowardCap) {
        user.prefs.sentToday += 1;
        delivery.countedTowardCap = true;
      }
    }

    const provider = this.providers[delivery.channel];
    const outcome = provider.attempt(this.nowSec, this.rng);
    if (outcome === 'ok') {
      delivery.attempts += 1;
      delivery.status = 'delivered';
      delivery.deliveredAt = this.nowSec;
      delivery.history.push(`delivered via ${delivery.channel} at t=${this.nowSec}s`);
      return true;
    }
    if (outcome === 'rate-limited' || outcome === 'circuit-open') {
      // Throttling is not a failed attempt: it must not burn the retry budget.
      const wait = Math.max(1, provider.bucket.waitSec(this.nowSec));
      delivery.history.push(
        `${outcome} by ${delivery.channel} provider; retry in ${wait.toFixed(1)}s`,
      );
      this.queue.schedule(delivery, this.nowSec + wait);
      return true;
    }
    // outcome === 'failed'
    delivery.attempts += 1;
    delivery.history.push(`provider attempt ${delivery.attempts} failed`);
    if (delivery.attempts >= this.config.maxAttempts) {
      this.queue.addToDlq(delivery);
      this.record(`DLQ: ${delivery.key} after ${delivery.attempts} attempts`);
      return true;
    }
    const delay = backoffDelay(
      delivery.attempts,
      this.config.backoffBaseSec,
      this.config.backoffCapSec,
      this.rng,
    );
    delivery.history.push(`backoff ${delay.toFixed(1)}s before attempt ${delivery.attempts + 1}`);
    this.queue.schedule(delivery, this.nowSec + delay);
    return true;
  }

  /** Advance the fake clock, processing work as it becomes due. */
  advance(seconds: number): void {
    const end = this.nowSec + seconds;
    // Step size: 1s keeps the sim readable; quiet-hours jumps of hours are
    // still cheap because idle steps only peek at the heap top.
    while (this.nowSec < end) {
      this.nowSec = Math.min(end, this.nowSec + 1);
      this.process();
    }
    this.process();
  }

  /** Next scheduled time across the delay heap (for "fast-forward" buttons). */
  nextScheduledAt(): number | null {
    const { scheduled } = this.queue.snapshot(1);
    return scheduled.length > 0 ? scheduled[0].atSec : null;
  }

  stats(): Record<string, number> {
    const counts: Record<string, number> = {
      submitted: this.ledger.size,
      delivered: 0,
      suppressed: 0,
      dlq: 0,
      queuedOrScheduled: 0,
    };
    for (const delivery of this.ledger.values()) {
      if (delivery.status === 'delivered') counts.delivered += 1;
      else if (delivery.status === 'suppressed') counts.suppressed += 1;
      else if (delivery.status === 'dlq') counts.dlq += 1;
      else counts.queuedOrScheduled += 1;
    }
    return counts;
  }
}

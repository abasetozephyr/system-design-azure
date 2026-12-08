/**
 * The sequencer and its two replicas.
 *
 * One thread owns the book. Everything that changes it arrives as a command on a
 * single ordered stream: gateway → pre-trade risk → sequence → journal → engine.
 * The second engine consumes the same stream and produces the same state but no
 * output, so losing the first one costs the time to swap a flag, not the state.
 *
 * Commands are queued into a fixed ring and drained by the engine. When the ring
 * is full the gateway is told to shed, which is the only correct answer: growing
 * the queue only turns a throughput problem into a latency problem.
 */

import { OrderBook } from './orderBook';
import { mulberry32, tailish } from './rng';
import type { EngineEvent, OrderRequest } from './types';

export type CommandKind = 'new' | 'cancel' | 'amend';

/** Modelled nanoseconds per hop: the design point, not a benchmark. */
export interface StageNs {
  gateway: number;
  risk: number;
  sequence: number;
  journal: number;
  engine: number;
  publish: number;
  total: number;
}

export interface JournalEntry {
  seq: number;
  kind: CommandKind;
  orderId: number;
  request?: OrderRequest;
  amend?: { qty?: number; price?: number };
  at: number;
  stage: StageNs;
}

export interface RiskLimits {
  maxOrderQty: number;
  maxNotional: number;
  priceBandPct: number;
  maxCommandsPerSecond: number;
  killSwitch: boolean;
}

export interface IntakeResult {
  ok: boolean;
  reason?: string;
  seq?: number;
}

export interface DrainResult {
  applied: number;
  events: EngineEvent[];
  primaryDigest: string;
  secondaryDigest: string;
}

export interface NodeStats {
  accepted: number;
  rejected: number;
  throttled: number;
  shed: number;
  gaps: number;
  repaired: number;
  failovers: number;
  commands: number;
  ringDepth: number;
  ringHighWater: number;
  journalBytes: number;
  lastStageNs: StageNs;
}

export interface NodeConfig {
  symbol: string;
  tickSize: number;
  referencePrice: number;
  ringCapacity?: number;
  limits?: Partial<RiskLimits>;
}

export const DEFAULT_LIMITS: RiskLimits = {
  maxOrderQty: 1_000_000,
  maxNotional: 2_000_000_00,
  priceBandPct: 10,
  maxCommandsPerSecond: 250_000,
  killSwitch: false,
};

const EMPTY_STAGE: StageNs = {
  gateway: 0,
  risk: 0,
  sequence: 0,
  journal: 0,
  engine: 0,
  publish: 0,
  total: 0,
};

export class TradingNode {
  primary: OrderBook;
  secondary: OrderBook;
  journal: JournalEntry[] = [];
  stats: NodeStats = {
    accepted: 0,
    rejected: 0,
    throttled: 0,
    shed: 0,
    gaps: 0,
    repaired: 0,
    failovers: 0,
    commands: 0,
    ringDepth: 0,
    ringHighWater: 0,
    journalBytes: 0,
    lastStageNs: EMPTY_STAGE,
  };
  limits: RiskLimits;

  private readonly config: NodeConfig;
  private readonly capacity: number;
  private ring: number[] = [];
  private seq = 0;
  private expected = 1;
  private missing = new Set<number>();
  private dropNext = false;
  private rand = mulberry32(0x5eed);
  private windowStart = 0;
  private windowCount = 0;

  constructor(config: NodeConfig) {
    this.config = config;
    this.capacity = config.ringCapacity ?? 4096;
    this.limits = { ...DEFAULT_LIMITS, ...(config.limits ?? {}) };
    this.primary = this.makeBook();
    this.secondary = this.makeBook();
  }

  private makeBook(): OrderBook {
    return new OrderBook({
      symbol: this.config.symbol,
      tickSize: this.config.tickSize,
      referencePrice: this.config.referencePrice,
    });
  }

  // ---------------------------------------------------------------- intake

  intake(
    kind: CommandKind,
    request: OrderRequest | undefined,
    now: number,
    options?: { orderId?: number; amend?: { qty?: number; price?: number } }
  ): IntakeResult {
    if (this.limits.killSwitch) {
      this.stats.rejected += 1;
      return { ok: false, reason: 'kill switch: all new orders rejected' };
    }
    if (this.stats.ringDepth >= this.capacity) {
      this.stats.shed += 1;
      return { ok: false, reason: 'sequencer ring full: shed at the gateway' };
    }

    if (now - this.windowStart >= 1000) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    this.windowCount += 1;
    if (this.windowCount > this.limits.maxCommandsPerSecond) {
      this.stats.throttled += 1;
      return { ok: false, reason: 'session throttle: commands per second exceeded' };
    }

    if (request) {
      const reason = this.riskCheck(request);
      if (reason) {
        this.stats.rejected += 1;
        return { ok: false, reason };
      }
    }

    this.seq += 1;
    const seq = this.seq;
    const stage = this.modelLatency();
    this.stats.lastStageNs = stage;
    this.stats.commands += 1;

    const entry: JournalEntry = {
      seq,
      kind,
      orderId: request ? request.id : options?.orderId ?? 0,
      request,
      amend: options?.amend,
      at: now,
      stage,
    };
    this.journal.push(entry);
    this.stats.journalBytes += 96;
    this.ring.push(seq);
    this.stats.ringDepth = this.ring.length;
    this.stats.ringHighWater = Math.max(this.stats.ringHighWater, this.ring.length);
    this.stats.accepted += 1;
    return { ok: true, seq };
  }

  private riskCheck(request: OrderRequest): string | undefined {
    const band = this.limits.priceBandPct / 100;
    const reference = this.primary.lastPrice || this.config.referencePrice;
    if (request.type === 'market' || request.type === 'stop') {
      if (request.qty > this.limits.maxOrderQty) return `order size above the ${this.limits.maxOrderQty} limit`;
      return undefined;
    }
    const price = request.price ?? 0;
    if (price <= 0) return 'limit order without a price';
    if (request.qty > this.limits.maxOrderQty) return `order size above the ${this.limits.maxOrderQty} limit`;
    if (Math.abs(price - reference) / reference > band) {
      return `price outside the ${(band * 100).toFixed(1)}% band around ${reference}`;
    }
    if (price * request.qty > this.limits.maxNotional) return 'notional above the firm limit';
    return undefined;
  }

  /**
   * The model: a fixed cost per hop plus a tail. The tail is not decoration —
   * it is what the queue depth and the group commit actually do, and it is why
   * an average is a useless number for a trading system.
   */
  private modelLatency(): StageNs {
    const gateway = 16_000 + tailish(this.rand) * 12_000;
    const risk = 8_000 + tailish(this.rand) * 5_000;
    const sequence = 1_200 + this.rand() * 800;
    const journal = 3_500 + tailish(this.rand) * 2_500;
    const engine = 5_000 + tailish(this.rand) * 4_000;
    const publish = 2_500 + this.rand() * 1_500;
    const total = gateway + risk + sequence + journal + engine + publish;
    return { gateway, risk, sequence, journal, engine, publish, total };
  }

  // ----------------------------------------------------------------- drain

  drain(max: number): DrainResult {
    const journal = this.journal;
    let applied = 0;
    const events: EngineEvent[] = [];

    while (this.ring.length > 0 && applied < max) {
      const seq = this.ring.shift() as number;
      const entry = journal[seq - 1];
      if (!entry) continue;
      applied += 1;
      events.push(...this.applyEntry(entry, true));
    }
    this.stats.ringDepth = this.ring.length;
    return {
      applied,
      events,
      primaryDigest: this.primary.digest(),
      secondaryDigest: this.secondary.digest(),
    };
  }

  /**
   * Apply one journal entry to both replicas. The secondary skips an entry when
   * the stream is deliberately broken, which is the gap the repair path heals.
   */
  private applyEntry(entry: JournalEntry, allowOutput: boolean): EngineEvent[] {
    const events = this.applyTo(this.primary, entry);
    if (this.dropNext) {
      this.dropNext = false;
      this.missing.add(entry.seq);
      this.stats.gaps += 1;
      return allowOutput ? events : [];
    }
    this.applyTo(this.secondary, entry);
    this.expected = entry.seq + 1;
    return allowOutput ? events : [];
  }

  private applyTo(book: OrderBook, entry: JournalEntry): EngineEvent[] {
    if (entry.kind === 'new' && entry.request) return book.submit(entry.request);
    if (entry.kind === 'cancel') return book.cancel(entry.orderId);
    if (entry.kind === 'amend') return book.amend(entry.orderId, entry.amend ?? {});
    return [];
  }

  // ------------------------------------------------------- replication paths

  /** Lose the next command on the way to the secondary: the digest diverges. */
  injectGap(): void {
    this.dropNext = true;
  }

  repair(): number {
    if (this.missing.size === 0) return 0;
    const seqs = Array.from(this.missing).sort((a, b) => a - b);
    for (const seq of seqs) {
      const entry = this.journal[seq - 1];
      if (entry) this.applyTo(this.secondary, entry);
      this.expected = seq + 1;
    }
    this.missing.clear();
    this.stats.repaired += 1;
    return seqs.length;
  }

  /**
   * Kill the primary. The secondary is already at the same sequence, so this is
   * a flag swap; the missing entries, if any, are the RPO the operator sees.
   */
  failover(): { lost: number } {
    const lost = this.missing.size;
    this.primary = this.secondary;
    const rebuilt = this.rebuild();
    this.secondary = rebuilt.book;
    this.missing.clear();
    this.stats.failovers += 1;
    return { lost };
  }

  /** Rebuild from the journal alone: the proof that the state machine is deterministic. */
  rebuild(): { book: OrderBook; digest: string; commands: number } {
    const book = this.makeBook();
    for (const entry of this.journal) this.applyTo(book, entry);
    return { book, digest: book.digest(), commands: this.journal.length };
  }

  /**
   * After promoting a lagging replica, the runbook step is to replay the journal
   * before accepting a single order. Nothing is lost that the journal has.
   */
  resync(): { digest: string; commands: number } {
    const rebuilt = this.rebuild();
    this.primary = rebuilt.book;
    this.missing.clear();
    this.secondary = this.rebuild().book;
    return { digest: rebuilt.digest, commands: rebuilt.commands };
  }

  replay(): { ok: boolean; digest: string; primary: string; commands: number } {
    const rebuilt = this.rebuild();
    const primary = this.primary.digest();
    return {
      ok: rebuilt.digest === primary,
      digest: rebuilt.digest,
      primary,
      commands: rebuilt.commands,
    };
  }

  pending(): number {
    return this.ring.length;
  }

  ringView(limit = 24): number[] {
    return this.ring.slice(0, limit);
  }

  latestStage(): StageNs {
    return this.stats.lastStageNs;
  }

  missingSeqs(): number[] {
    return Array.from(this.missing).sort((a, b) => a - b);
  }

  lastSeq(): number {
    return this.seq;
  }
}

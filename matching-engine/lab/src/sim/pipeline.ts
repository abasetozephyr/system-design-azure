/**
 * What the operator sees when the venue is busy: arrivals at the gateway, the
 * sequencer ring filling, the engine thread draining it, and the answer to
 * "what happens when the input rate is above the engine's rate".
 *
 * The only three honest answers are shed, throttle or queue, and queueing a
 * low-latency system is the one that quietly turns a capacity problem into a
 * latency problem nobody measured. This model shows all three.
 */

import { mulberry32 } from '../engine/rng';
import { TradingNode } from '../engine/sequencer';
import type { OrderRequest } from '../engine/types';

export interface PipelineConfig {
  symbol: string;
  tickSize: number;
  referencePrice: number;
  /** Orders per second offered by clients. */
  arrivalsPerSecond: number;
  /** Commands per second the gateway and risk tier can admit. */
  gatewayPerSecond: number;
  /** Commands per second the single engine thread can match and journal. */
  enginePerSecond: number;
  gatewayQueueCap: number;
}

export const BASELINE_PIPELINE: PipelineConfig = {
  symbol: 'ACME',
  tickSize: 1,
  referencePrice: 19_000,
  arrivalsPerSecond: 120_000,
  gatewayPerSecond: 200_000,
  enginePerSecond: 140_000,
  gatewayQueueCap: 20_000,
};

export interface TickReport {
  arrivals: number;
  shedAtGateway: number;
  admitted: number;
  rejected: number;
  applied: number;
  pending: number;
  ring: number;
  commands: number;
  gaps: number;
  lastStageNs: number;
  primaryDigest: string;
  secondaryDigest: string;
}

export class PipelineSim {
  node: TradingNode;
  config: PipelineConfig;
  private queue: OrderRequest[] = [];
  private rand: () => number;
  private nextId = 1;
  private accumulator = 0;
  private clock = 0;
  private last: TickReport;

  constructor(config: PipelineConfig = BASELINE_PIPELINE) {
    this.config = { ...config };
    this.node = new TradingNode({
      symbol: config.symbol,
      tickSize: config.tickSize,
      referencePrice: config.referencePrice,
      ringCapacity: 8192,
    });
    this.rand = mulberry32(0xc0ffee);
    this.last = this.emptyReport();
  }

  private emptyReport(): TickReport {
    return {
      arrivals: 0,
      shedAtGateway: 0,
      admitted: 0,
      rejected: 0,
      applied: 0,
      pending: this.queue.length,
      ring: this.node.pending(),
      commands: this.node.stats.commands,
      gaps: this.node.stats.gaps,
      lastStageNs: this.node.latestStage().total,
      primaryDigest: this.node.primary.digest(),
      secondaryDigest: this.node.secondary.digest(),
    };
  }

  tick(dtMs: number): TickReport {
    this.clock += dtMs;
    const report = this.emptyReport();
    report.arrivals = 0;
    report.shedAtGateway = 0;
    report.admitted = 0;
    report.rejected = 0;

    // 1. Clients send orders. Above the gateway's queue cap the excess is shed
    //    with an immediate "throttled" answer, not parked in memory. A venue
    //    also stops admitting when its own book is saturated: an unbounded book
    //    is the same failure as an unbounded queue.
    this.accumulator += (this.config.arrivalsPerSecond * dtMs) / 1000;
    while (this.accumulator >= 1) {
      this.accumulator -= 1;
      report.arrivals += 1;
      if (
        this.queue.length >= this.config.gatewayQueueCap ||
        this.node.primary.restingCount() > 30_000
      ) {
        report.shedAtGateway += 1;
        continue;
      }
      this.queue.push(this.makeOrder());
    }

    // 2. The gateway admits what it can into the sequencer.
    let gatewayBudget = (this.config.gatewayPerSecond * dtMs) / 1000 + (this.carryGateway ?? 0);
    const gatewayWhole = Math.floor(gatewayBudget);
    this.carryGateway = gatewayBudget - gatewayWhole;
    let admitted = 0;
    while (this.queue.length > 0 && admitted < gatewayWhole) {
      const order = this.queue.shift() as OrderRequest;
      const result = this.node.intake('new', order, this.clock);
      admitted += 1;
      if (!result.ok) report.rejected += 1;
    }
    report.admitted = admitted;

    // 3. The engine thread drains its ring. It never runs slower than one
    //    command per iteration; the rate is the design point, not a benchmark.
    let engineBudget = (this.config.enginePerSecond * dtMs) / 1000 + (this.carryEngine ?? 0);
    const engineWhole = Math.max(1, Math.floor(engineBudget));
    this.carryEngine = engineBudget - engineWhole;
    const drained = this.node.drain(engineWhole);
    report.applied = drained.applied;

    report.pending = this.queue.length;
    report.ring = this.node.pending();
    report.commands = this.node.stats.commands;
    report.gaps = this.node.stats.gaps;
    report.lastStageNs = this.node.latestStage().total;
    report.primaryDigest = drained.primaryDigest;
    report.secondaryDigest = drained.secondaryDigest;
    this.last = report;
    return report;
  }

  private carryGateway = 0;
  private carryEngine = 0;

  private makeOrder(): OrderRequest {
    const side = this.rand() < 0.5 ? 'buy' : 'sell';
    // Most retail flow is IOC: fill what you can, cancel the rest. A market in
    // which every order rested would grow a book without bound, which is a
    // property of this model, not of a real venue.
    const tif = this.rand() < 0.8 ? 'IOC' : 'GTC';
    const drift = Math.round(this.rand() * 30);
    const price =
      side === 'buy'
        ? this.config.referencePrice + drift
        : Math.max(1, this.config.referencePrice - drift);
    return {
      id: this.nextId++,
      client: this.rand() < 0.2 ? 'HFT-FLOW' : 'RETAIL-APP',
      side,
      type: 'limit',
      tif,
      qty: 100 + Math.floor(this.rand() * 900),
      price,
    };
  }

  latest(): TickReport {
    return this.last;
  }

  reset(config: PipelineConfig = this.config): void {
    this.config = { ...config };
    this.node = new TradingNode({
      symbol: config.symbol,
      tickSize: config.tickSize,
      referencePrice: config.referencePrice,
      ringCapacity: 8192,
    });
    this.queue = [];
    this.rand = mulberry32(0xc0ffee);
    this.nextId = 1;
    this.accumulator = 0;
    this.clock = 0;
    this.carryGateway = 0;
    this.carryEngine = 0;
    this.last = this.emptyReport();
  }
}

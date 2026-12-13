/**
 * Simulated worldwide traffic for the Live Dashboard chapter.
 *
 * Shape mirrors azure-deployment-design.md §9: each region is an "emitter"
 * producing 1 s aggregates; the global view is the exact sum of regions
 * (aggregates are additive — no sampling). Injection scenarios (dinner
 * rush, rain, region outage) mutate the emitters the way production
 * incidents would, so the dashboard answers are measured, not scripted.
 */
import { mulberry32 } from './types';

export type ScenarioName = 'normal' | 'rush' | 'rain' | 'outage';

export interface RegionState {
  id: string;
  name: string;
  share: number; // fraction of global demand
  sessionsOnline: number;
  placementsPerSec: number;
  couriersOnline: number;
  couriersDelivering: number;
  ordersByStatus: Record<string, number>;
  etaErrorMin: number;
  paymentSuccessRate: number;
  healthy: boolean;
}

export interface GlobalSnapshot {
  tick: number;
  sessionsOnline: number;
  placementsPerSec: number;
  couriersOnline: number;
  couriersDelivering: number;
  ordersByStatus: Record<string, number>;
  etaErrorMin: number;
  paymentSuccessRate: number;
  regionsDown: number;
  regions: RegionState[];
}

const STATUSES = ['placed', 'preparing', 'on_the_way', 'delivered_last_min'] as const;

const REGIONS: { id: string; name: string; share: number }[] = [
  { id: 'eus', name: 'East US', share: 0.22 },
  { id: 'neu', name: 'North Europe', share: 0.18 },
  { id: 'sea', name: 'Southeast Asia', share: 0.2 },
  { id: 'ind', name: 'India Central', share: 0.16 },
  { id: 'eastus2', name: 'East US 2 / Brazil', share: 0.12 },
  { id: 'jap', name: 'Japan East', share: 0.12 },
];

const BASE = {
  sessions: 12_000_000,
  placementsPerSec: 4_500,
  couriersOnline: 350_000,
};

export class LiveSim {
  private rnd = mulberry32(42);
  private tick = 0;
  private scenario: ScenarioName = 'normal';
  private downRegion: string | null = null;
  private regions: RegionState[] = REGIONS.map((r) => ({
    id: r.id, name: r.name, share: r.share, healthy: true,
    sessionsOnline: 0, placementsPerSec: 0, couriersOnline: 0, couriersDelivering: 0,
    ordersByStatus: {}, etaErrorMin: 2.4, paymentSuccessRate: 0.998,
  }));
  private history: number[] = []; // global placements/s ring buffer (last 120 ticks)

  setScenario(s: ScenarioName): void {
    this.scenario = s;
    if (s === 'outage') this.downRegion = 'neu';
    else this.downRegion = null;
    for (const r of this.regions) r.healthy = r.id !== this.downRegion;
  }

  getScenario(): ScenarioName { return this.scenario; }

  /** Advance one simulated second; returns the rolled-up global snapshot. */
  step(): GlobalSnapshot {
    this.tick += 1;
    const rush = this.scenario === 'rush' ? 1.9 : 1;
    const rain = this.scenario === 'rain' ? 1.45 : 1;
    const demand = rush * rain;

    // When a region is down, Front Door shifts its share to the survivors
    // (with a small efficiency loss) — the global total barely moves, the
    // per-region bars move a lot. That is the point of the exercise.
    const downShare = this.downRegion ? (this.regions.find((r) => r.id === this.downRegion)?.share ?? 0) : 0;
    const liveShare = 1 - downShare;

    for (const r of this.regions) {
      if (!r.healthy) {
        r.sessionsOnline = 0; r.placementsPerSec = 0; r.couriersOnline = 0; r.couriersDelivering = 0;
        r.ordersByStatus = {}; continue;
      }
      const effectiveShare = (r.share + downShare * (r.share / Math.max(liveShare, 0.01))) ;
      const jitter = 0.94 + this.rnd() * 0.12;
      r.sessionsOnline = Math.round(BASE.sessions * effectiveShare * demand * jitter * this.diurnal());
      r.placementsPerSec = Math.round(BASE.placementsPerSec * effectiveShare * demand * jitter);
      r.couriersOnline = Math.round(BASE.couriersOnline * effectiveShare * (this.scenario === 'rain' ? 0.86 : 1) * jitter);
      const deliveringRatio = this.scenario === 'rush' ? 0.82 : this.scenario === 'rain' ? 0.78 : 0.71;
      r.couriersDelivering = Math.round(r.couriersOnline * deliveringRatio * (0.96 + this.rnd() * 0.08));
      const inFlight = r.placementsPerSec * 540; // ~9 min cycle
      r.ordersByStatus = {
        placed: Math.round(inFlight * 0.08),
        preparing: Math.round(inFlight * 0.34),
        on_the_way: Math.round(inFlight * 0.5),
        delivered_last_min: Math.round(r.placementsPerSec * 60 * 0.55),
      };
      r.etaErrorMin = this.scenario === 'rain' ? 3.6 + this.rnd() * 0.5
        : this.scenario === 'rush' ? 3.0 + this.rnd() * 0.4
        : 2.2 + this.rnd() * 0.4;
      r.paymentSuccessRate = 0.996 + this.rnd() * 0.003;
    }

    const global: GlobalSnapshot = {
      tick: this.tick,
      sessionsOnline: 0, placementsPerSec: 0, couriersOnline: 0, couriersDelivering: 0,
      ordersByStatus: {}, etaErrorMin: 0, paymentSuccessRate: 0,
      regionsDown: this.regions.filter((r) => !r.healthy).length,
      regions: this.regions.map((r) => ({ ...r, ordersByStatus: { ...r.ordersByStatus } })),
    };
    let etaWeighted = 0, payWeighted = 0, weight = 0;
    for (const r of this.regions) {
      global.sessionsOnline += r.sessionsOnline;
      global.placementsPerSec += r.placementsPerSec;
      global.couriersOnline += r.couriersOnline;
      global.couriersDelivering += r.couriersDelivering;
      for (const s of STATUSES) global.ordersByStatus[s] = (global.ordersByStatus[s] ?? 0) + (r.ordersByStatus[s] ?? 0);
      if (r.healthy && r.placementsPerSec > 0) {
        etaWeighted += r.etaErrorMin * r.placementsPerSec;
        payWeighted += r.paymentSuccessRate * r.placementsPerSec;
        weight += r.placementsPerSec;
      }
    }
    global.etaErrorMin = weight ? etaWeighted / weight : 0;
    global.paymentSuccessRate = weight ? payWeighted / weight : 0;

    this.history.push(global.placementsPerSec);
    if (this.history.length > 120) this.history.shift();
    return global;
  }

  private diurnal(): number {
    // Gentle wave so the numbers breathe even in the normal scenario.
    return 0.92 + 0.08 * Math.sin(this.tick / 18);
  }

  placementsHistory(): number[] { return [...this.history]; }
}

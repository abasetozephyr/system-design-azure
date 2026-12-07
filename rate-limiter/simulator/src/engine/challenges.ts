import type { Config, TickRow } from './types';
import { probeBoundary } from './algorithms';

export interface Summary {
  decisionsPerSec: number;
  allowedPerSec: number;
  deniedPerSec: number;
  redisOpsPerSec: number;
  originPerSec: number;
  p99: number;
  overUnitsPerSec: number;
  ticks: number;
}

/** Average the last second of ticks, so every number in the UI is per second. */
export function summarize(history: TickRow[], ticks = 10): Summary {
  const slice = history.slice(-ticks);
  const n = Math.max(1, slice.length);
  const scale = 10 / n;
  const sum = (get: (row: TickRow) => number): number => slice.reduce((a, row) => a + get(row), 0) * scale;
  const last = slice[slice.length - 1];
  return {
    decisionsPerSec: sum((r) => r.decisions),
    allowedPerSec: sum((r) => r.allowed),
    deniedPerSec: sum((r) => r.denied),
    redisOpsPerSec: sum((r) => r.redisOps),
    originPerSec: sum((r) => r.originRequests),
    p99: last ? last.p99 : 0,
    overUnitsPerSec: sum((r) => r.overUnits),
    ticks: slice.length,
  };
}

export interface ChallengeInput {
  cfg: Config;
  summary: Summary;
  overAdmissionMs: number;
}

export interface Challenge {
  id: string;
  title: string;
  task: string;
  why: string;
  /** What the challenge is watching right now, in one line. */
  watch: (input: ChallengeInput) => string;
  pass: (input: ChallengeInput) => boolean;
}

export const CHALLENGES: Challenge[] = [
  {
    id: 'burst',
    title: '1. Prove the boundary burst',
    task: 'Set the algorithm to fixedWindow, a key limit of 100/s, and leave the label on. The probe sends 800 requests across a one-second boundary.',
    why: 'A fixed window admits up to twice its limit across a boundary. Nothing in the code is wrong; the window is the design (§11.2).',
    watch: ({ cfg }) =>
      'fixed window probe: ' + probeBoundary('fixedWindow', cfg.keyRate, cfg.keyRate) + ' admitted in the 400 ms across the boundary',
    pass: ({ cfg }) => probeBoundary('fixedWindow', cfg.keyRate, cfg.keyRate) >= 90,
  },
  {
    id: 'noburst',
    title: '2. Remove the burst without losing the limit',
    task: 'Switch to GCRA (or the sliding window counter) at the same 100/s and confirm the boundary admits almost nothing extra.',
    why: 'GCRA has no window id, so there is no boundary to burst across; the sliding window counter decays the previous window instead (§11.4, §11.6).',
    watch: ({ cfg }) =>
      'current probe: ' + probeBoundary(cfg.algorithm, cfg.keyRate, cfg.keyRate) + ' admitted in the same 400 ms',
    pass: ({ cfg }) =>
      cfg.algorithm !== 'fixedWindow' && probeBoundary(cfg.algorithm, cfg.keyRate, cfg.keyRate) <= 60,
  },
  {
    id: 'bound',
    title: '3. Bound the over-admission',
    task: 'Keep the worst-case burst at or below two seconds of the tenant contract, with at least 2,000 decisions/s of demand.',
    why: 'The lease is what makes the bound computable: serving pods × lease size, not "eventually consistent" (§10.2).',
    watch: ({ overAdmissionMs, cfg }) =>
      'worst case: ' + overAdmissionMs.toFixed(2) + ' s of a ' + cfg.tenantRate + '/s contract',
    pass: ({ overAdmissionMs, cfg }) => overAdmissionMs <= 2100 && overAdmissionMs > 0 && cfg.rps >= 2000,
  },
  {
    id: 'quiet',
    title: '4. Keep Redis quiet',
    task: 'Hold Redis at or below 6% of decisions, while the limiter still denies the demand above the contract.',
    why: 'Leases and local cells carry 95% of decisions. If Redis sees every request, the fast path is not being used (§12.1).',
    watch: ({ summary }) =>
      'Redis ops: ' + Math.round(summary.redisOpsPerSec) + '/s for ' + Math.round(summary.decisionsPerSec) + ' decisions/s',
    pass: ({ summary }) =>
      summary.decisionsPerSec > 500 &&
      summary.redisOpsPerSec <= 0.06 * summary.decisionsPerSec + 1,
  },
  {
    id: 'origin',
    title: '5. Protect the origin',
    task: 'With a tenant contract of at least 1,000/s, keep requests reaching the origin at or below 110% of the contract.',
    why: 'A deny that still calls the origin has already failed. The limiter is there to protect it, not to observe it (§5.3).',
    watch: ({ summary, cfg }) =>
      'origin: ' + Math.round(summary.originPerSec) + '/s against a ' + cfg.tenantRate + '/s contract',
    pass: ({ summary, cfg }) =>
      cfg.tenantRate >= 1000 &&
      summary.decisionsPerSec > 500 &&
      summary.originPerSec <= 1.1 * cfg.tenantRate,
  },
  {
    id: 'outage',
    title: '6. Survive losing Redis',
    task: 'Turn Redis down, keep the emergency cap at 30%, and hold at least 20% of demand admitted while strict routes stay closed.',
    why: 'Fail open with a cap, fail closed for quota and money. The alternative is either an outage or a firehose (§13.3, §13.4).',
    watch: ({ summary, cfg }) =>
      cfg.redisDown
        ? 'admitted: ' + Math.round(summary.allowedPerSec) + '/s for ' + Math.round(summary.decisionsPerSec) + '/s of demand'
        : 'Redis is up: this challenge only counts while it is down',
    pass: ({ summary, cfg }) =>
      cfg.redisDown &&
      summary.decisionsPerSec > 300 &&
      summary.allowedPerSec >= 0.2 * summary.decisionsPerSec &&
      summary.originPerSec <= 1.4 * cfg.tenantRate,
  },
];

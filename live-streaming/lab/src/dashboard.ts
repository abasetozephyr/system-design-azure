import fixture from '../../fixtures/cross-region.csv?raw';

export const REGIONS = ['us', 'eu', 'au'] as const;
export type Region = typeof REGIONS[number];
export const REGION_NAME = { us: 'North America', eu: 'Europe', au: 'Australia' };
export const CUT_SECONDS = 5;
export const WIRE_TOPOLOGY = 1;
export type Catalog = ReadonlyMap<string, { accountId: string; origin: Region }>;
export interface Score { readonly id: string; readonly viewers: number }
export interface Snapshot {
  readonly id: string;
  readonly epoch: number;
  readonly asOf: number;
  readonly active: number;
  readonly viewers: number;
  readonly streams: readonly Score[];
  readonly accounts: readonly (Score & { readonly streams: readonly Score[] })[];
  readonly viewersByRegion: Readonly<Record<Region, number>>;
  readonly health: Readonly<Health>;
}
interface Health { starts: number; startupMs: number; deliverySeconds: number; rebufferSeconds: number; hits: number; requests: number; ingestErrors: number }
const emptyHealth = (): Health => ({ starts: 0, startupMs: 0, deliverySeconds: 0, rebufferSeconds: 0, hits: 0, requests: 0, ingestErrors: 0 });
export interface Report {
  readonly region: Region;
  readonly topology: number;
  readonly term: number;
  readonly epoch: number;
  // One sealed batch per shard/cut in the lab; the epoch is also its sequence.
  readonly fromOffset: number;
  readonly throughOffset: number;
  readonly counts: ReadonlyMap<string, number>;
  readonly live: ReadonlyMap<string, boolean>;
  readonly health: Readonly<Health>;
}
const order = (a: Score, b: Score) => b.viewers - a.viewers || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const shard = (id: string) => {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (Math.imul(hash, 31) + id.charCodeAt(i)) | 0;
  return (hash >>> 0) % 8;
};

// Teach the exact shard merge; Java shows the incremental score index and heap.
export function topK(entries: readonly Score[], limit: number): Score[] {
  const lists = Array.from({ length: 8 }, () => [] as Score[]);
  for (const entry of entries) lists[shard(entry.id)].push(entry);
  return lists.flatMap(list => list.sort(order).slice(0, limit)).sort(order).slice(0, limit);
}

export class CutCoordinator {
  latest: Snapshot | undefined;
  private readonly pending = new Map<number, Map<Region, Report>>();
  private readonly offsets = { us: 0, eu: 0, au: 0 };
  private readonly terms = { us: 1, eu: 1, au: 1 };
  private readonly counts = { us: new Map<string, number>(), eu: new Map<string, number>(), au: new Map<string, number>() };
  private readonly hosts = new Set<string>();
  constructor(private readonly catalog: Catalog) {}

  fence(region: Region, term: number) {
    if (!Number.isSafeInteger(term) || term <= this.terms[region]) throw new Error('Term must advance');
    this.terms[region] = term;
    for (const reports of this.pending.values()) reports.delete(region);
  }

  receive(report: Report): 'ignored' | 'queued' | 'published' {
    const { region, topology, term, epoch, fromOffset, throughOffset } = report;
    if (!REGIONS.includes(region) || topology !== WIRE_TOPOLOGY || term !== this.terms[region] ||
        ![epoch, fromOffset, throughOffset].every(Number.isSafeInteger) || epoch <= (this.latest?.epoch ?? 0) ||
        fromOffset < 0 || throughOffset < fromOffset ||
        [...report.counts].some(([id, count]) => !this.catalog.has(id) || !Number.isSafeInteger(count) || count < 0) ||
        [...report.live].some(([id]) => this.catalog.get(id)?.origin !== region)) return 'ignored';
    const reports = this.pending.get(epoch) ?? new Map<Region, Report>();
    if (reports.has(region)) return 'ignored';
    reports.set(region, report);
    this.pending.set(epoch, reports);
    let published = false;
    for (;;) {
      const next = (this.latest?.epoch ?? 0) + 1;
      const cut = this.pending.get(next);
      if (!cut || cut.size !== REGIONS.length) break;
      // An invalid range does not poison the slot: allow a corrected replay.
      for (const r of REGIONS) if (cut.get(r)!.fromOffset !== this.offsets[r]) cut.delete(r);
      if (cut.size !== REGIONS.length) break;
      const health = emptyHealth();
      for (const r of REGIONS) {
        const batch = cut.get(r)!;
        this.offsets[r] = batch.throughOffset;
        for (const [id, count] of batch.counts) {
          if (count === 0) this.counts[r].delete(id); else this.counts[r].set(id, count);
        }
        for (const [id, live] of batch.live) {
          if (live) this.hosts.add(id); else this.hosts.delete(id);
        }
        for (const metric of Object.keys(health) as (keyof Health)[]) health[metric] += batch.health[metric];
      }
      this.pending.delete(next);
      this.latest = this.snapshot(next, health);
      published = true;
    }
    return published ? 'published' : 'queued';
  }

  get missing(): Region[] {
    const next = this.pending.get((this.latest?.epoch ?? 0) + 1);
    return REGIONS.filter(r => !next?.has(r));
  }

  private snapshot(epoch: number, health: Health): Snapshot {
    const viewersByRegion = { us: 0, eu: 0, au: 0 };
    const scores: Score[] = [];
    const byAccount = new Map<string, { id: string; viewers: number; streams: Score[] }>();
    for (const id of this.hosts) {
      let viewers = 0;
      for (const region of REGIONS) {
        const count = this.counts[region].get(id) ?? 0;
        viewersByRegion[region] += count;
        viewers += count;
      }
      const score = { id, viewers };
      scores.push(score);
      const { accountId } = this.catalog.get(id)!;
      const account = byAccount.get(accountId) ?? { id: accountId, viewers: 0, streams: [] };
      account.viewers += viewers;
      account.streams.push(score);
      byAccount.set(accountId, account);
    }
    return {
      id: `v${WIRE_TOPOLOGY}.${epoch.toString().padStart(4, '0')}`, epoch, asOf: epoch * CUT_SECONDS,
      active: this.hosts.size, viewers: REGIONS.reduce((sum, r) => sum + viewersByRegion[r], 0),
      streams: topK(scores, 50),
      accounts: topK([...byAccount.values()], 20).map(({ id, viewers }) => ({ id, viewers, streams: byAccount.get(id)!.streams.sort(order) })),
      viewersByRegion, health,
    };
  }
}

export function fixtureData() {
  const catalog = new Map<string, { accountId: string; origin: Region }>();
  const demand = { us: new Map<string, number>(), eu: new Map<string, number>(), au: new Map<string, number>() };
  for (const line of fixture.trim().split(/\r?\n/)) {
    if (line.startsWith('#')) continue;
    const [source, prefix, owner, size, viewers] = line.split(',');
    const region = source as Region;
    for (let i = 0; i < Number(size); i++) {
      const id = prefix + i;
      catalog.set(id, { accountId: owner + i, origin: prefix.startsWith('local') ? region : 'eu' });
      demand[region].set(id, Number(viewers));
    }
  }
  return { catalog, demand };
}

export const emptyReport = (region: Region, epoch: number): Report => ({
  region, epoch, term: 1, topology: WIRE_TOPOLOGY, counts: new Map(), live: new Map(),
  fromOffset: 0, throughOffset: 0, health: emptyHealth(),
});

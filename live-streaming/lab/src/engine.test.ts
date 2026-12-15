import { describe, expect, it } from 'vitest';
import { capacity, scenarios } from './capacity';
import { CutCoordinator, REGIONS, emptyReport, fixtureData, topK } from './dashboard';
import { BroadcastLab } from './simulator';

const ticks = (lab: BroadcastLab, n: number) => { for (let i = 0; i < n; i++) lab.tick(); };

describe('capacity model', () => {
  it('separates viewer fan-out from production ingest', () => {
    expect(capacity(scenarios.viewers)).toMatchObject({ egressBps: 3e15, ingestBps: 4e12, heartbeatsPerSecond: 1e8, partsPerSecond: 2e9, playlistsPerSecond: 2e9 });
    expect(capacity(scenarios.broadcasters)).toMatchObject({ egressBps: 3e14, ingestBps: 4e15, archiveBytesPerHour: 1.8e18, hotBytes: 6e15 });
  });
});

describe('complete cuts and exact leaderboard', () => {
  it('finds a global winner absent from all geographic top 50s and rolls up all account streams', () => {
    const lab = new BroadcastLab();
    for (const r of REGIONS) {
      const scores = [...lab.data.demand[r]].map(([id, viewers]) => ({ id, viewers }));
      expect(topK(scores, 50).some(s => s.id === 'cross-0')).toBe(false);
    }
    const snap = lab.snapshot;
    expect(snap).toMatchObject({ active: 182, viewers: 2026 });
    expect(snap.streams).toHaveLength(50);
    expect(snap.streams.slice(0, 3)).toEqual([
      { id: 'cross-0', viewers: 30 }, { id: 'second-0', viewers: 16 }, { id: 'local-au-0', viewers: 11 },
    ]);
    expect(snap.accounts).toHaveLength(20);
    expect(snap.accounts[0]).toEqual({ id: 'shared-0', viewers: 46, streams: snap.streams.slice(0, 2) });
  });

  it('rolls up accounts even when none of their streams makes the stream leaderboard', () => {
    const catalog = new Map<string, { accountId: string; origin: 'eu' }>();
    const live = new Map<string, boolean>();
    const counts = new Map<string, number>();
    for (let i = 0; i < 62; i++) {
      const id = `stream-${i}`;
      catalog.set(id, { origin: 'eu', accountId: i < 60 ? `owner-${i}` : 'shared' });
      live.set(id, true);
      counts.set(id, i < 60 ? 11 : 10);
    }
    const c = new CutCoordinator(catalog);
    c.receive(emptyReport('us', 1));
    c.receive(emptyReport('au', 1));
    c.receive({ ...emptyReport('eu', 1), live, counts });
    expect(c.latest?.streams.every(row => row.viewers === 11)).toBe(true);
    expect(c.latest?.accounts[0]).toMatchObject({ id: 'shared', viewers: 20, streams: [{ id: 'stream-60' }, { id: 'stream-61' }] });
  });

  it('keeps the last snapshot while media continues, then replays the lost region', () => {
    const lab = new BroadcastLab();
    const initial = lab.snapshot;
    const part = lab.mediaPart;
    lab.setOutage('eu');
    lab.viral = true;
    ticks(lab, 11);
    expect(lab.stale).toBe(true);
    expect(lab.coordinator.missing).toEqual(['eu']);
    expect(lab.snapshot).toBe(initial);
    expect(lab.mediaPart).toBeGreaterThan(part);
    lab.duplicate();
    expect(lab.snapshot).toBe(initial);
    lab.reconnect();
    expect(lab.stale).toBe(false);
    expect(lab.snapshot.epoch).toBe(3);
    expect(lab.snapshot.streams[0].id).toBe('second-0');
    expect(lab.snapshot.streams[0].viewers).toBeGreaterThan(2000);
    expect(lab.snapshot.viewers).toBe(REGIONS.reduce((n, r) => n + lab.snapshot.viewersByRegion[r], 0));
  });

  it('buffers future batches and converges to the same result in either delivery order', () => {
    const lab = new BroadcastLab();
    const baseline = new BroadcastLab();
    lab.reorderNext();
    ticks(lab, 5);
    expect(lab.snapshot.epoch).toBe(1);
    ticks(lab, 5);
    ticks(baseline, 10);
    expect(lab.snapshot).toEqual(baseline.snapshot);
    const latest = lab.snapshot;
    lab.duplicate();
    expect(lab.snapshot).toBe(latest);
  });

  it('rejects an old writer and does not publish over a missing input range', () => {
    const { catalog } = fixtureData();
    const c = new CutCoordinator(catalog);
    c.receive(emptyReport('us', 1));
    c.receive(emptyReport('au', 1));
    c.receive(emptyReport('eu', 2));
    c.fence('eu', 2);
    expect(c.receive(emptyReport('eu', 1))).toBe('ignored');
    c.receive({ ...emptyReport('eu', 1), term: 2, fromOffset: 1, throughOffset: 2 });
    expect(c.latest).toBeUndefined();
    expect(c.missing).toEqual(['eu']);
    expect(c.receive({ ...emptyReport('eu', 1), term: 2 })).toBe('published');
    c.receive(emptyReport('us', 2));
    c.receive(emptyReport('au', 2));
    expect(c.latest?.epoch).toBe(1);
    c.receive({ ...emptyReport('eu', 2), term: 2 });
    expect(c.latest?.epoch).toBe(2);
  });

  it('applies tombstones and ranks ties by immutable ID', () => {
    const { catalog } = fixtureData();
    const c = new CutCoordinator(catalog);
    for (const r of REGIONS) c.receive({ ...emptyReport(r, 1), ...(r === 'eu' && {
      live: new Map([['second-0', true], ['cross-0', true]]), counts: new Map([['second-0', 5], ['cross-0', 5]]),
    }) });
    expect(c.latest?.streams.map(r => r.id)).toEqual(['cross-0', 'second-0']);
    for (const r of REGIONS) c.receive({ ...emptyReport(r, 2), ...(r === 'eu' && {
      live: new Map([['second-0', false]]), counts: new Map([['cross-0', 0]]),
    }) });
    expect(c.latest).toMatchObject({ active: 1, viewers: 0, streams: [{ id: 'cross-0', viewers: 0 }] });
  });
});

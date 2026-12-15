import { CUT_SECONDS, CutCoordinator, REGIONS, REGION_NAME, emptyReport, fixtureData, type Region, type Report } from './dashboard';

export const BASE_TIME = Date.UTC(2026, 0, 1, 12);
export class BroadcastLab {
  readonly data = fixtureData();
  readonly coordinator = new CutCoordinator(this.data.catalog);
  seconds = 0;
  viral = false;
  private seed = 513;
  private readonly offsets = { us: 0, eu: 0, au: 0 };
  private readonly lastCounts = { us: new Map<string, number>(), eu: new Map<string, number>(), au: new Map<string, number>() };
  private readonly buffered: Report[] = [];
  private readonly lastSent = new Map<Region, Report>();
  private readonly held: Report[] = [];
  private reorder = false;
  private outage: Region | undefined;
  note = 'All regions sealed the first cut.';

  constructor() { this.publishCut(1); this.seconds = CUT_SECONDS; }

  private nextRandom(max: number) {
    this.seed = (Math.imul(1664525, this.seed) + 1013904223) >>> 0;
    return this.seed % max;
  }

  private send(report: Report) {
    this.coordinator.receive(report);
    this.lastSent.set(report.region, report);
  }

  private publishCut(epoch: number) {
    for (const region of REGIONS) {
      const counts = new Map<string, number>();
      let sessions = 0;
      const last = this.lastCounts[region];
      for (const [id, demand] of this.data.demand[region]) {
        const value = demand + (epoch === 1 ? 0 : this.nextRandom(5) - 2) + (this.viral && id === 'second-0' ? 1000 : 0);
        if (last.get(id) !== value) counts.set(id, value);
        last.set(id, value);
        sessions += value;
      }
      const live = new Map<string, boolean>();
      if (epoch === 1) for (const [id, stream] of this.data.catalog) if (stream.origin === region) live.set(id, true);
      // Logical input offsets for this toy cut: one observation per synthetic active session.
      const fromOffset = this.offsets[region];
      this.offsets[region] += sessions;
      const starts = 4 + this.nextRandom(14);
      const report: Report = { ...emptyReport(region, epoch), counts, live, fromOffset, throughOffset: this.offsets[region], health: {
        starts, startupMs: starts * (1050 + this.nextRandom(450)),
        deliverySeconds: sessions * CUT_SECONDS, rebufferSeconds: this.nextRandom(36),
        hits: sessions * 9 + this.nextRandom(sessions), requests: sessions * 10, ingestErrors: this.nextRandom(3),
      } };
      if (region === this.outage) this.buffered.push(report);
      else if (region === 'eu' && this.reorder) this.held.push(report);
      else this.send(report);
    }
    if (this.held.length === 2) {
      const [earlier, later] = this.held;
      this.send(later);
      this.send(earlier);
      this.held.length = 0;
      this.reorder = false;
      this.note = `Delivered EU cut ${later.epoch} before ${earlier.epoch}; publication requires cuts in order.`;
    }
  }

  tick() {
    this.seconds++;
    if (this.seconds % CUT_SECONDS === 0) this.publishCut(this.seconds / CUT_SECONDS);
  }

  setOutage(region: Region) {
    if (this.outage) this.reconnect();
    this.outage = region;
    this.note = `${REGION_NAME[region]} still plays video. Its next reporting batch will wait in the local log.`;
  }

  reconnect() {
    const who = this.outage;
    this.outage = undefined;
    const count = this.buffered.length;
    for (const report of this.buffered.splice(0)) this.send(report);
    if (who) this.note = `${REGION_NAME[who]} reconnected; replayed ${count} sealed batches.`;
  }

  duplicate() {
    const report = this.lastSent.get('us');
    if (report) {
      const result = this.coordinator.receive(report);
      this.note = `Redelivered US cut ${report.epoch}: ${result}. No session was counted twice.`;
    }
  }

  reorderNext() {
    this.reorder = true;
    this.note = 'Holding the next EU batch until the following cut arrives.';
  }

  get offline() { return this.outage; }
  get reordering() { return this.reorder; }
  get snapshot() { return this.coordinator.latest!; }
  get age() { return this.seconds - this.snapshot.asOf; }
  get stale() { return this.age >= CUT_SECONDS; }
  get mediaPart() { return this.seconds * 2; }
}

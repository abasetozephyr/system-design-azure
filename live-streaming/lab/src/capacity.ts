export interface Workload {
  viewers: number;
  broadcasters: number;
  watchMbps: number;
  ingestMbps: number;
  recordFraction: number;
}

export const scenarios: Record<'viewers' | 'broadcasters', Workload> = {
  viewers: { viewers: 1e9, broadcasters: 1e6, watchMbps: 3, ingestMbps: 4, recordFraction: 0.1 },
  broadcasters: { viewers: 1e8, broadcasters: 1e9, watchMbps: 3, ingestMbps: 4, recordFraction: 1 },
};

export function capacity(w: Workload) {
  const egressBps = w.viewers * w.watchMbps * 1e6;
  const ingestBps = w.broadcasters * w.ingestMbps * 1e6;
  return {
    egressBps, ingestBps,
    heartbeatsPerSecond: w.viewers / 10,
    partsPerSecond: w.viewers / 0.5,
    playlistsPerSecond: w.viewers / 0.5,
    archiveBytesPerHour: ingestBps / 8 * 3600 * w.recordFraction,
    hotBytes: w.broadcasters * w.ingestMbps * 1e6 / 8 * 12,
  };
}

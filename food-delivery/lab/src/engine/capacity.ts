export interface CapacityInput {
  registeredUsers: number;
  dauShare: number;          // fraction of registered active on peak day
  ordersPerDau: number;
  dinnerHourShare: number;   // fraction of daily orders in the peak hour
  burstFactor: number;       // minute-burst multiplier over the peak-hour average
  couriersOnlinePeak: number;
  fixIntervalSec: number;    // courier GPS cadence while delivering
  browsePerOrder: number;    // menu reads per placed order
  avgCycleMin: number;       // placed -> delivered
}

export const BASELINE: CapacityInput = {
  registeredUsers: 500_000_000,
  dauShare: 0.12,
  ordersPerDau: 0.67,
  dinnerHourShare: 0.18,
  burstFactor: 2.2,
  couriersOnlinePeak: 350_000,
  fixIntervalSec: 4,
  browsePerOrder: 30,
  avgCycleMin: 9,
};

export interface CapacityResult {
  dau: number;
  ordersPerDay: number;
  peakHourOrdersPerSec: number;
  burstPlacementsPerSec: number;
  browseReadsPerSec: number;
  locationWritesPerSec: number;
  orderEventsPerSec: number;
  inFlightOrders: number;
  peakSessions: number;
}

export function computeCapacity(i: CapacityInput): CapacityResult {
  const dau = i.registeredUsers * i.dauShare;
  const ordersPerDay = dau * i.ordersPerDau;
  const peakHourOrdersPerSec = (ordersPerDay * i.dinnerHourShare) / 3600;
  const burstPlacementsPerSec = peakHourOrdersPerSec * i.burstFactor;
  return {
    dau,
    ordersPerDay,
    peakHourOrdersPerSec,
    burstPlacementsPerSec,
    browseReadsPerSec: burstPlacementsPerSec * i.browsePerOrder,
    locationWritesPerSec: i.couriersOnlinePeak / i.fixIntervalSec,
    orderEventsPerSec: burstPlacementsPerSec * 7,
    inFlightOrders: burstPlacementsPerSec * i.avgCycleMin * 60,
    peakSessions: dau * 0.2,
  };
}

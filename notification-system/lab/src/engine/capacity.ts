/**
 * The capacity model behind system-design.md §3. One table of
 * inputs, pure arithmetic out — the Scale page sliders feed this, and the
 * checked thresholds are the same ones the doc names in prose.
 */
export interface CapacityInputs {
  registeredUsers: number;
  dau: number;
  peakConcurrentConnections: number;
  /** Notification events per day (one event = one logical notification). */
  eventsPerDay: number;
  pushPerDay: number;
  inboxWritesPerDay: number;
  emailPerDay: number;
  smsPerDay: number;
  /** Largest single broadcast, recipients. */
  broadcastRecipients: number;
  /** Broadcast must finish inside this window, seconds. */
  broadcastWindowSec: number;
  /** Peak-to-average factor for the busiest minute. */
  peakFactor: number;
  inboxRowBytes: number;
  retentionDays: number;
}

export const BASELINE_CAPACITY: CapacityInputs = {
  registeredUsers: 150_000_000,
  dau: 40_000_000,
  peakConcurrentConnections: 8_000_000,
  eventsPerDay: 4_000_000_000,
  pushPerDay: 1_200_000_000,
  inboxWritesPerDay: 2_600_000_000,
  emailPerDay: 150_000_000,
  smsPerDay: 20_000_000,
  broadcastRecipients: 30_000_000,
  broadcastWindowSec: 3600,
  peakFactor: 4.8,
  inboxRowBytes: 512,
  retentionDays: 90,
};

export interface CapacityResult {
  avgEventsPerSec: number;
  peakEventsPerSec: number;
  peakPushPerSec: number;
  peakInboxWritesPerSec: number;
  peakEmailPerSec: number;
  broadcastPerSec: number;
  /** Gateway nodes at 1M live connections each. */
  gatewayNodes: number;
  inboxBytesPerDay: number;
  inboxStoragerequiredGB: number;
  /** Documents: headline numbers the Scale page checks against thresholds. */
  checks: { label: string; value: string; ok: boolean }[];
}

const CONNECTIONS_PER_GATEWAY = 1_000_000;

export function computeCapacity(input: CapacityInputs): CapacityResult {
  const perSec = (perDay: number) => perDay / 86_400;
  const avgEventsPerSec = perSec(input.eventsPerDay);
  const peakEventsPerSec = avgEventsPerSec * input.peakFactor;
  const peakPushPerSec = perSec(input.pushPerDay) * input.peakFactor;
  const peakInboxWritesPerSec = perSec(input.inboxWritesPerDay) * input.peakFactor;
  const peakEmailPerSec = perSec(input.emailPerDay) * input.peakFactor;
  const broadcastPerSec = input.broadcastRecipients / input.broadcastWindowSec;
  const gatewayNodes = Math.ceil(input.peakConcurrentConnections / CONNECTIONS_PER_GATEWAY);
  const inboxBytesPerDay = input.inboxWritesPerDay * input.inboxRowBytes;
  const inboxStoragerequiredGB = (inboxBytesPerDay * input.retentionDays) / 1e9;
  const budgetPushPerSec = (input.pushPerDay / 86_400) * input.peakFactor;

  const checks = [
    {
      label: 'Peak push rate inside provider budget (350k/s with burst)',
      value: `${Math.round(peakPushPerSec).toLocaleString('en-US')}/s`,
      ok: peakPushPerSec <= 350_000,
    },
    {
      label: 'Broadcast drains inside its window at provider rate',
      value: `${Math.round(broadcastPerSec).toLocaleString('en-US')}/s needed`,
      ok: broadcastPerSec <= budgetPushPerSec,
    },
    {
      label: 'Realtime gateways fit the connection count',
      value: `${gatewayNodes} nodes × 1M conn`,
      ok: input.peakConcurrentConnections <= gatewayNodes * CONNECTIONS_PER_GATEWAY,
    },
    {
      label: 'Inbox retention fits the storage budget (< 200 TB)',
      value: `${Math.round(inboxStoragerequiredGB).toLocaleString('en-US')} GB`,
      ok: inboxStoragerequiredGB * 1e9 <= 200e12,
    },
    {
      label: 'Peak events/s inside the queue fabric budget (500k/s)',
      value: `${Math.round(peakEventsPerSec).toLocaleString('en-US')}/s`,
      ok: peakEventsPerSec <= 500_000,
    },
  ];

  return {
    avgEventsPerSec,
    peakEventsPerSec,
    peakPushPerSec,
    peakInboxWritesPerSec,
    peakEmailPerSec,
    broadcastPerSec,
    gatewayNodes,
    inboxBytesPerDay,
    inboxStoragerequiredGB,
    checks,
  };
}

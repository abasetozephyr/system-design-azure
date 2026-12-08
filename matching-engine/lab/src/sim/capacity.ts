/**
 * The capacity model the design is sized with. It is arithmetic, not telemetry:
 * every number here is a design point that appears again in §3, §12 and §16 of
 * the written design, so changing an input means changing the document too.
 *
 * It exists because the interesting number is not "500 million users". It is the
 * peak order rate, the commands per second per engine thread, and — much larger
 * than either — the market data fan-out.
 */

export interface CapacityInputs {
  dau: number;
  ordersPerUserPerDay: number;
  peakFactor: number;
  symbols: number;
  engineShards: number;
  /** Commands per second one engine thread can match and journal. */
  engineCapacity: number;
  commandsPerOrder: number;
  /** Share of daily users with a live streaming session at the peak. */
  concurrentShare: number;
  updatesPerSession: number;
  messageBytes: number;
  bookMemoryMb: number;
  replicas: number;
  targetUtilization: number;
}

export const BASELINE_CAPACITY: CapacityInputs = {
  dau: 500_000_000,
  ordersPerUserPerDay: 3,
  peakFactor: 8,
  symbols: 8_000,
  engineShards: 32,
  engineCapacity: 200_000,
  commandsPerOrder: 1.6,
  concurrentShare: 0.004,
  updatesPerSession: 12,
  messageBytes: 220,
  bookMemoryMb: 256,
  replicas: 2,
  targetUtilization: 0.6,
};

export interface CapacityModel {
  ordersPerDay: number;
  peakOrdersPerSecond: number;
  commandsPerSecond: number;
  perEngine: number;
  utilization: number;
  shardsNeeded: number;
  symbolsPerShard: number;
  hotSymbolRate: number;
  sessions: number;
  mdMessagesPerSecond: number;
  mdGbps: number;
  distributors: number;
  engineMemoryGb: number;
  journalMbPerSecond: number;
  journalTbPerDay: number;
  status: 'comfortable' | 'hot' | 'overloaded';
  verdict: string;
}

export function modelCapacity(inputs: CapacityInputs): CapacityModel {
  const ordersPerDay = inputs.dau * inputs.ordersPerUserPerDay;
  const peakOrdersPerSecond = (ordersPerDay / 86_400) * inputs.peakFactor;
  const commandsPerSecond = peakOrdersPerSecond * inputs.commandsPerOrder;
  const perEngine = commandsPerSecond / Math.max(1, inputs.engineShards);
  const utilization = perEngine / Math.max(1, inputs.engineCapacity);
  const shardsNeeded = Math.max(
    1,
    Math.ceil(commandsPerSecond / (inputs.engineCapacity * inputs.targetUtilization))
  );
  const symbolsPerShard = Math.ceil(inputs.symbols / Math.max(1, inputs.engineShards));
  // The top 1% of symbols take a quarter of the flow. That is the skew that
  // decides whether one thread can keep up, not the average across 8,000 names.
  const hotSymbolRate = (peakOrdersPerSecond * 0.25) / Math.max(1, inputs.symbols * 0.01);
  const sessions = inputs.dau * inputs.concurrentShare;
  const mdMessagesPerSecond = sessions * inputs.updatesPerSession;
  const mdGbps = (mdMessagesPerSecond * inputs.messageBytes * 8) / 1e9;
  const distributors = Math.max(1, Math.ceil(mdGbps / 2.5));
  const engineMemoryGb = (inputs.engineShards * inputs.replicas * inputs.bookMemoryMb) / 1024;
  const journalMbPerSecond = (commandsPerSecond * 96) / 1e6;
  const journalTbPerDay = (journalMbPerSecond * 86_400) / 1e6;

  const status: CapacityModel['status'] =
    utilization >= 1 ? 'overloaded' : utilization >= inputs.targetUtilization ? 'hot' : 'comfortable';

  const verdict =
    status === 'comfortable'
      ? `The busiest engine runs at ${(utilization * 100).toFixed(0)}% of one thread. ${shardsNeeded} shard${shardsNeeded === 1 ? '' : 's'} would carry this rate at ${(inputs.targetUtilization * 100).toFixed(0)}% — the other ${Math.max(0, inputs.engineShards - shardsNeeded)} are headroom for a lost zone. The real scale is the ${mdMessagesPerSecond.toFixed(0)} market data messages/s, not the ${commandsPerSecond.toFixed(0)} order commands/s.`
      : status === 'hot'
        ? `The busiest engine is at ${(utilization * 100).toFixed(0)}%: the knee, not the cliff. You need ${shardsNeeded} shards to keep every thread under ${(inputs.targetUtilization * 100).toFixed(0)}%, and the hot symbol alone is ${hotSymbolRate.toFixed(0)} orders/s.`
        : `One engine thread cannot take this: ${commandsPerSecond.toFixed(0)} commands/s across ${inputs.engineShards} shards is ${(utilization * 100).toFixed(0)}% of a thread each. Add shards, shard symbols further, or shed at the gateway — a bigger queue only moves the failure.`;

  return {
    ordersPerDay,
    peakOrdersPerSecond,
    commandsPerSecond,
    perEngine,
    utilization,
    shardsNeeded,
    symbolsPerShard,
    hotSymbolRate,
    sessions,
    mdMessagesPerSecond,
    mdGbps,
    distributors,
    engineMemoryGb,
    journalMbPerSecond,
    journalTbPerDay,
    status,
    verdict,
  };
}

export interface CostRow {
  item: string;
  quantity: string;
  monthly: number;
  note: string;
}

/**
 * Indicative monthly cost. Prices are captured around the writing date and are
 * meant to be replaced by the Azure pricing calculator, not quoted to a board.
 */
export function costRows(model: CapacityModel, inputs: CapacityInputs): CostRow[] {
  const engineHosts = inputs.engineShards * inputs.replicas;
  const engineCost = engineHosts * 3_900;
  const gatewayPods = Math.max(4, Math.ceil(model.sessions / 40_000));
  const gatewayCost = gatewayPods * 140;
  const distributorCost = model.distributors * 1_200;
  const frontDoorCost = Math.ceil((model.ordersPerDay / 10_000) * 0.0075 * 30);
  const pubsubCost = Math.ceil((model.sessions / 1_000) * 1.2 * 30);
  const eventHubsCost = Math.ceil(Math.max(2, model.journalMbPerSecond / 2)) * 1_200;
  const sqlCost = 9_600;
  const adxCost = 2_400;
  const storageCost = Math.ceil(model.journalTbPerDay * 30 * 0.023 * 12);
  const monitoringCost = 1_500 + gatewayPods * 25;

  return [
    {
      item: 'Engine hosts (Dedicated Host, 2 replicas)',
      quantity: `${engineHosts} hosts`,
      monthly: engineCost,
      note: 'The only expensive part that must not be shared with another tenant.',
    },
    {
      item: 'Gateways (AKS, zone-redundant)',
      quantity: `${gatewayPods} pods on 6 nodes`,
      monthly: gatewayCost + 6 * 420,
      note: 'Stateless and elastic: this is where the user count is absorbed.',
    },
    {
      item: 'Market data distributors',
      quantity: `${model.distributors} at 2.5 Gbps`,
      monthly: distributorCost,
      note: 'Sized in gigabits, not in users: conflation is the lever.',
    },
    {
      item: 'Front Door + WAF',
      quantity: `${Math.round(model.ordersPerDay / 1e9)}B requests/month`,
      monthly: frontDoorCost,
      note: 'Anycast, TLS, WAF and the region routing decision.',
    },
    {
      item: 'Web PubSub (sessions)',
      quantity: `${Math.round(model.sessions / 1_000)}k concurrent`,
      monthly: pubsubCost,
      note: 'Sockets are cheap until you hold hundreds of millions at once.',
    },
    {
      item: 'Event Hubs (journal shipping)',
      quantity: `${Math.ceil(Math.max(2, model.journalMbPerSecond / 2))} PTU`,
      monthly: eventHubsCost,
      note: 'The cross-region RPO is the time this link spends behind.',
    },
    {
      item: 'Azure SQL (trades, positions, clearing)',
      quantity: '2 regions, Business Critical',
      monthly: sqlCost,
      note: 'Off the hot path; batched and idempotent.',
    },
    {
      item: 'Data Explorer (surveillance, analytics)',
      quantity: '2 clusters, 4 nodes',
      monthly: adxCost,
      note: 'The regulator’s record is queried here, not in the trading path.',
    },
    {
      item: 'Archive storage + immutable policy',
      quantity: `${Math.round(model.journalTbPerDay)} TB/day`,
      monthly: storageCost,
      note: 'Every command, forever; the cheapest component in the bill.',
    },
    {
      item: 'Observability and on-call',
      quantity: `${gatewayPods} pods instrumented`,
      monthly: monitoringCost,
      note: 'Per-symbol latency, digest mismatch and ring depth are the three alarms.',
    },
  ];
}

export function modelForRegion(model: CapacityModel, share: number): {
  commandsPerSecond: number;
  sessions: number;
  mdGbps: number;
} {
  return {
    commandsPerSecond: model.commandsPerSecond * share,
    sessions: model.sessions * share,
    mdGbps: model.mdGbps * share,
  };
}

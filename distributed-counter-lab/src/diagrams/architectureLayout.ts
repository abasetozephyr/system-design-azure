import { REGIONS, formatCompact, formatInt, sizingFor, type Tier } from '../data/tiers';
import type { NodeKind } from '../data/nodeInfo';

export const MAP_WIDTH = 1216;
export const CARD_W = 180;
export const CARD_H = 58;

const ROW0 = 214;
const ROW_STEP = 102;
const COL = { app: 200, eh: 470, agg: 740, redis: 1010 };
const CENTER = 608;

export type PathKey = 'fast' | 'authoritative' | 'replication';

export interface MapNodeSpec {
  id: string;
  kind: NodeKind;
  x: number;
  y: number;
  meta: string;
  region?: string;
}

export interface MapEdgeSpec {
  id: string;
  d: string;
  path: PathKey;
  from?: string;
  to?: string;
  dashed?: boolean;
  label?: string;
  labelX?: number;
  labelY?: number;
  labelAnchor?: 'start' | 'middle' | 'end';
}

export interface RegionRow {
  id: string;
  short: string;
  name: string;
  city: string;
  y: number;
}

export interface GroupSpec {
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
}

export interface Layout {
  width: number;
  height: number;
  nodes: MapNodeSpec[];
  edges: MapEdgeSpec[];
  regions: RegionRow[];
  group: GroupSpec | null;
}

export function buildLayout(tier: Tier): Layout {
  const sizing = sizingFor(tier);
  const rows = REGIONS.slice(0, tier.regionCount);
  const showPipeline = tier.index >= 1;
  const showGroup = tier.index >= 2 && rows.length > 1;

  const lastRowY = ROW0 + (rows.length - 1) * ROW_STEP;
  const g1 = ROW0 + rows.length * ROW_STEP + 24;
  const g2 = g1 + 94;
  const height = g2 + CARD_H + 36;

  const nodes: MapNodeSpec[] = [];
  const edges: MapEdgeSpec[] = [];

  const regionRows: RegionRow[] = rows.map((region, index) => ({
    id: region.id,
    short: region.short,
    name: region.name,
    city: region.city,
    y: ROW0 + index * ROW_STEP,
  }));

  nodes.push({
    id: 'clients',
    kind: 'clients',
    x: CENTER - CARD_W / 2,
    y: 20,
    meta: `${formatCompact(tier.users)} users · ${formatInt(tier.rpsAvg)} RPS`,
  });
  nodes.push({
    id: 'frontdoor',
    kind: 'frontdoor',
    x: CENTER - CARD_W / 2,
    y: 94,
    meta:
      tier.index >= 3
        ? 'edge tally · 1:10 sample'
        : 'anycast · WAF · origin failover',
  });

  edges.push({
    id: 'clients-frontdoor',
    from: 'clients',
    to: 'frontdoor',
    path: 'fast',
    d: `M${CENTER},78 L${CENTER},94`,
  });

  for (const row of regionRows) {
    const cy = row.y + CARD_H / 2;
    const appCx = COL.app + CARD_W / 2;

    nodes.push({
      id: `app-${row.id}`,
      kind: 'app',
      x: COL.app,
      y: row.y,
      region: row.name,
      meta: `~${sizing.podsPerRegion} pods · ${formatCompact(sizing.rpsPerRegionPeak)} RPS`,
    });

    edges.push({
      id: `frontdoor-app-${row.id}`,
      from: 'frontdoor',
      to: `app-${row.id}`,
      path: 'fast',
      d: `M${CENTER},152 C${CENTER},${row.y - 28} ${appCx},${row.y - 28} ${appCx},${row.y}`,
    });

    if (showPipeline) {
      nodes.push({
        id: `eh-${row.id}`,
        kind: 'eh',
        x: COL.eh,
        y: row.y,
        region: row.name,
        meta: `${sizing.partitions} partitions · ${sizing.eventHubTUs} TUs`,
      });
      nodes.push({
        id: `agg-${row.id}`,
        kind: 'agg',
        x: COL.agg,
        y: row.y,
        region: row.name,
        meta: '1 per partition · idempotent',
      });
    }

    nodes.push({
      id: `redis-${row.id}`,
      kind: 'redis',
      x: COL.redis,
      y: row.y,
      region: row.name,
      meta: showPipeline
        ? `${tier.shards} shards · ${showGroup ? 'CRDT counters' : 'INCRBY'}`
        : '1 key · INCRBY',
    });

    if (showPipeline) {
      edges.push({
        id: `app-eh-${row.id}`,
        from: `app-${row.id}`,
        to: `eh-${row.id}`,
        path: 'fast',
        d: `M${COL.app + CARD_W},${cy} L${COL.eh},${cy}`,
        label: row.id === regionRows[0].id ? '1 s batch' : undefined,
        labelX: COL.app + CARD_W + 8,
        labelY: row.y + CARD_H - 8,
      });
      edges.push({
        id: `eh-agg-${row.id}`,
        from: `eh-${row.id}`,
        to: `agg-${row.id}`,
        path: 'fast',
        d: `M${COL.eh + CARD_W},${cy} L${COL.agg},${cy}`,
      });
      edges.push({
        id: `agg-redis-${row.id}`,
        from: `agg-${row.id}`,
        to: `redis-${row.id}`,
        path: 'fast',
        d: `M${COL.agg + CARD_W},${cy} L${COL.redis},${cy}`,
      });
    } else {
      edges.push({
        id: `app-redis-${row.id}`,
        from: `app-${row.id}`,
        to: `redis-${row.id}`,
        path: 'fast',
        d: `M${COL.app + CARD_W},${cy} L${COL.redis},${cy}`,
        label: 'direct INCRBY',
        labelX: 640,
        labelY: cy - 8,
      });
    }
  }

  const group: GroupSpec | null = showGroup
    ? {
        x: 995,
        y: ROW0 - 18,
        w: 212,
        h: (rows.length - 1) * ROW_STEP + CARD_H + 34,
        label: 'CRDT group · increments merge',
      }
    : null;

  if (showPipeline) {
    nodes.push({
      id: 'blob',
      kind: 'blob',
      x: COL.eh,
      y: g1,
      meta: 'Capture · RA-GRS',
    });
    nodes.push({
      id: 'adx',
      kind: 'adx',
      x: COL.agg,
      y: g1,
      meta: 'authoritative · ~1 min lag',
    });
    nodes.push({
      id: 'recon',
      kind: 'recon',
      x: COL.redis,
      y: g1,
      meta: 'every 60 s · drift latch',
    });
    nodes.push({
      id: 'pubsub',
      kind: 'pubsub',
      x: COL.agg,
      y: g2,
      meta: '1 s deltas · WebSocket',
    });

    // One trunk behind the Event Hubs column: every regional namespace
    // captures into the same archive account.
    edges.push({
      id: 'capture-trunk',
      from: 'eh-eu',
      to: 'blob',
      path: 'authoritative',
      d: `M485,${ROW0 + CARD_H / 2} L485,${g1}`,
      label: 'capture',
      labelX: 492,
      labelY: g1 - 12,
    });
    edges.push({
      id: 'blob-adx',
      from: 'blob',
      to: 'adx',
      path: 'authoritative',
      d: `M${COL.eh + CARD_W},${g1 + CARD_H / 2} L${COL.agg},${g1 + CARD_H / 2}`,
    });
    edges.push({
      id: 'adx-recon',
      from: 'adx',
      to: 'recon',
      path: 'authoritative',
      d: `M${COL.agg + CARD_W},${g1 + CARD_H / 2} L${COL.redis},${g1 + CARD_H / 2}`,
    });
    edges.push({
      id: 'recon-correct',
      from: 'recon',
      to: group ? 'group' : `redis-${regionRows[0].id}`,
      path: 'authoritative',
      dashed: true,
      d: `M1100,${g1} L1100,${group ? group.y + group.h : lastRowY + CARD_H}`,
      label: 'correction',
      labelX: 1094,
      labelY: g1 - 10,
      labelAnchor: 'end',
    });

    // One trunk behind the aggregator column: every regional consumer
    // publishes its 1 s delta to the same Web PubSub resource.
    edges.push({
      id: 'delta-trunk',
      from: 'agg-eu',
      to: 'pubsub',
      path: 'fast',
      d: `M755,${ROW0 + CARD_H / 2} L755,${g1 - 14} L935,${g1 - 14} L935,${g2 + CARD_H / 2} L920,${g2 + CARD_H / 2}`,
      label: '1 s deltas',
      labelX: 762,
      labelY: g1 - 22,
    });
    edges.push({
      id: 'pubsub-dashboard',
      from: 'pubsub',
      to: 'dashboard',
      path: 'fast',
      d: `M${COL.agg + CARD_W},${g2 + CARD_H / 2} L${COL.redis},${g2 + CARD_H / 2}`,
      label: 'push',
      labelX: COL.agg + CARD_W + 10,
      labelY: g2 + 20,
    });
  } else {
    edges.push({
      id: 'redis-dashboard',
      from: 'redis-eu',
      to: 'dashboard',
      path: 'fast',
      dashed: true,
      d: `M1100,${ROW0 + CARD_H} L1100,${g2}`,
      label: 'poll · 2 s',
      labelX: 1108,
      labelY: g2 - 18,
    });
  }

  nodes.push({
    id: 'dashboard',
    kind: 'dashboard',
    x: COL.redis,
    y: g2,
    meta: showPipeline ? 'snapshot + deltas' : 'poll every 2 s',
  });
  nodes.push({
    id: 'monitor',
    kind: 'monitor',
    x: COL.app,
    y: g1,
    meta: 'SLOs · gap alerts',
  });
  nodes.push({
    id: 'grafana',
    kind: 'grafana',
    x: COL.app,
    y: g2,
    meta: 'ops dashboards',
  });
  nodes.push({
    id: 'platform',
    kind: 'platform',
    x: COL.eh,
    y: g2,
    meta: 'Key Vault · MI · ACR',
  });
  edges.push({
    id: 'monitor-grafana',
    from: 'monitor',
    to: 'grafana',
    path: 'authoritative',
    dashed: true,
    d: `M290,${g1 + CARD_H} L290,${g2}`,
  });

  return {
    width: MAP_WIDTH,
    height,
    nodes,
    edges,
    regions: regionRows,
    group,
  };
}

/**
 * The map is the design's topology, not a deployment diagram: one box is one
 * responsibility, and the Azure service that takes it is named in the card. The
 * x/y are layout, so the SVG is a set of boxes and lines rather than a graph
 * layout algorithm running in the browser.
 */

export interface NodeSpec {
  id: string;
  label: string;
  tier: string;
  x: number;
  y: number;
  azure: string;
  role: string;
  protocol: string;
  latency: string;
  failure: string;
}

export const TIERS = [
  { label: 'Clients', x: 20, note: 'retail, professional, colo' },
  { label: 'Edge', x: 250, note: 'TLS, WAF, sessions' },
  { label: 'Trading core', x: 480, note: 'risk, sequence, match' },
  { label: 'Post-trade', x: 710, note: 'capture, clear, supervise' },
  { label: 'Data & operations', x: 940, note: 'feed, journal, watch' },
];

export const NODES: NodeSpec[] = [
  {
    id: 'mobile',
    label: 'Mobile app',
    tier: 'Clients',
    x: 20,
    y: 76,
    azure: 'Client side; talks to Front Door',
    role: 'Retail order entry and a conflated watchlist. The cheapest client to serve and the most numerous.',
    protocol: 'HTTPS, then a WebSocket for the watchlist',
    latency: 'One internet round trip; 40–150 ms is normal',
    failure: 'Retries idempotently with a client order id; the server deduplicates.',
  },
  {
    id: 'web',
    label: 'Web terminal',
    tier: 'Clients',
    x: 20,
    y: 146,
    azure: 'Client side; talks to Front Door',
    role: 'Active trader UI with depth, charts and order management.',
    protocol: 'HTTPS plus WebSocket',
    latency: 'One internet round trip',
    failure: 'Reconnect and resume from the last sequence seen.',
  },
  {
    id: 'fix',
    label: 'FIX / OUCH session',
    tier: 'Clients',
    x: 20,
    y: 216,
    azure: 'Gateway on AKS with a public Load Balancer',
    role: 'Firm and professional sessions with their own sequence numbers.',
    protocol: 'FIX 4.4 or a binary session protocol over TLS',
    latency: 'Sub-millisecond once colocated',
    failure: 'Session recovery by sequence number: a gap fill or a reject.',
  },
  {
    id: 'colo',
    label: 'Colo cross-connect',
    tier: 'Clients',
    x: 20,
    y: 286,
    azure: 'ExpressRoute Direct, private peering',
    role: 'The low-latency path: a private circuit that bypasses the public edge entirely.',
    protocol: 'Binary over a private circuit',
    latency: 'Microseconds of transport',
    failure: 'Diverse circuits; a single-circuit failure is a route change.',
  },
  {
    id: 'retail-feed',
    label: 'Retail market data',
    tier: 'Clients',
    x: 20,
    y: 356,
    azure: 'Web PubSub over a public endpoint',
    role: 'Conflated top of book for a watchlist, which is where the real fan-out lives.',
    protocol: 'WebSocket, JSON deltas',
    latency: 'Tens of milliseconds; conflation is deliberate',
    failure: 'Missed sequence triggers a snapshot refresh.',
  },
  {
    id: 'frontdoor',
    label: 'Front Door + WAF',
    tier: 'Edge',
    x: 250,
    y: 76,
    azure: 'Azure Front Door Premium with WAF',
    role: 'Global anycast entry, TLS termination, WAF, and the routing decision that finds the nearest healthy region.',
    protocol: 'HTTP/2 and WebSocket',
    latency: 'One anycast hop plus the WAF inspection',
    failure: 'Anycast removes a failed point of presence; a whole region is removed by health probes.',
  },
  {
    id: 'gateway',
    label: 'Order gateway',
    tier: 'Edge',
    x: 250,
    y: 146,
    azure: 'AKS, zone-redundant node pools',
    role: 'Stateless: authenticate, authorise, deduplicate, then hand the command to the sequencer.',
    protocol: 'Binary session protocol, then an internal queue',
    latency: 'Tens of microseconds',
    failure: 'A dead pod is replaced; a dead zone moves sessions to the other two.',
  },
  {
    id: 'sessions',
    label: 'Session & entitlement',
    tier: 'Edge',
    x: 250,
    y: 216,
    azure: 'Azure Managed Redis, zone-redundant',
    role: 'Which firm may trade which symbol, session sequence state and per-session throttles.',
    protocol: 'In-process cache, Redis for the shared truth',
    latency: 'Microseconds from cache, milliseconds on a miss',
    failure: 'Redis failover costs a cache miss, not a session: the gateway caches.',
  },
  {
    id: 'wsedge',
    label: 'Web PubSub',
    tier: 'Edge',
    x: 250,
    y: 286,
    azure: 'Azure Web PubSub, premium tier',
    role: 'Fan-out to millions of sockets without every distributor holding every connection.',
    protocol: 'WebSocket, server-sent deltas',
    latency: 'Tens of milliseconds, dominated by conflation and the last mile',
    failure: 'Reconnect and re-subscribe; no order state lives here.',
  },
  {
    id: 'traffic',
    label: 'Traffic Manager',
    tier: 'Edge',
    x: 250,
    y: 356,
    azure: 'Azure Traffic Manager plus Azure DNS',
    role: 'Region-level failover for the non-HTTP paths and the colo circuits.',
    protocol: 'DNS and health probes',
    latency: 'One TTL, not one round trip',
    failure: 'A region is taken out of rotation by a probe, not by a human.',
  },
  {
    id: 'risk',
    label: 'Pre-trade risk',
    tier: 'Trading core',
    x: 480,
    y: 76,
    azure: 'In-process with the gateway; limits replicated through Redis',
    role: 'Size, notional, price band, throttle and kill switch. A fat finger must die before the sequencer.',
    protocol: 'In-process call, no network hop',
    latency: 'Single-digit microseconds',
    failure: 'Fails closed: if the limits cannot be read, the order is rejected.',
  },
  {
    id: 'sequencer',
    label: 'Sequencer + journal',
    tier: 'Trading core',
    x: 480,
    y: 146,
    azure: 'Dedicated host, local NVMe, Event Hubs for shipping',
    role: 'One order for every command, a sequence number and an append to the journal before anything is applied.',
    protocol: 'Shared ring, then a durable append',
    latency: 'Microseconds, plus the group commit',
    failure: 'The journal is the recovery point; a lost host is a replay, not a lost market.',
  },
  {
    id: 'engineA',
    label: 'Engine shard A',
    tier: 'Trading core',
    x: 480,
    y: 216,
    azure: 'Dedicated Host, proximity placement group, single AZ',
    role: 'One thread, one book, one symbol set. The only component where order matters.',
    protocol: 'In-process, no I/O on the hot path',
    latency: 'Single-digit microseconds to match',
    failure: 'Crash-stop: the standby is promoted and the journal replays the difference.',
  },
  {
    id: 'engineB',
    label: 'Engine shard B',
    tier: 'Trading core',
    x: 480,
    y: 286,
    azure: 'Dedicated Host, a second host, same AZ pair',
    role: 'The other symbols. Symbols are the shard key because an order touches exactly one book.',
    protocol: 'In-process',
    latency: 'Single-digit microseconds',
    failure: 'Independent of A: one shard does not take the venue down.',
  },
  {
    id: 'standby',
    label: 'Hot standby',
    tier: 'Trading core',
    x: 480,
    y: 356,
    azure: 'Dedicated Host in another availability zone',
    role: 'Applies the same sequence to the same book and publishes nothing. Digest equality is the alarm.',
    protocol: 'Same journal stream, output suppressed',
    latency: 'A promotion, not a rebuild',
    failure: 'Its own failure is invisible to clients, which is the point.',
  },
  {
    id: 'auction',
    label: 'Auction controller',
    tier: 'Trading core',
    x: 480,
    y: 426,
    azure: 'Part of the engine process; scheduled by the reference clock',
    role: 'Switches the book into auction, collects orders, uncrosses at one price and reopens.',
    protocol: 'Engine mode change, journaled like any command',
    latency: 'The uncross is one pass; the schedule is the hard part',
    failure: 'An uncross is idempotent: a repeated command produces the same price.',
  },
  {
    id: 'capture',
    label: 'Trade capture',
    tier: 'Post-trade',
    x: 710,
    y: 76,
    azure: 'Azure SQL, Business Critical, zone-redundant',
    role: 'The durable record of every fill, written off the hot path but before the ack is trusted.',
    protocol: 'Batched inserts, idempotent on trade id',
    latency: 'Milliseconds, asynchronous to the match',
    failure: 'A queue in front of it, so a database pause is a lag, not a lost fill.',
  },
  {
    id: 'clearing',
    label: 'Clearing & settlement',
    tier: 'Post-trade',
    x: 710,
    y: 146,
    azure: 'Azure SQL plus a batch tier; files through Storage',
    role: 'Novation, netting, margin and the T+1 settlement obligations.',
    protocol: 'Batch, file-based, reconcilable',
    latency: 'Seconds to hours, deliberately',
    failure: 'Every step is a replayable file; a rerun is the recovery.',
  },
  {
    id: 'positions',
    label: 'Position keeper',
    tier: 'Post-trade',
    x: 710,
    y: 216,
    azure: 'Azure SQL and Managed Redis for the hot view',
    role: 'What each firm holds and what it can still trade against its limit.',
    protocol: 'Event-sourced from trades',
    latency: 'Milliseconds to the risk view',
    failure: 'Rebuilt by replaying the trade log, never by trusting the cache.',
  },
  {
    id: 'surveillance',
    label: 'Market abuse',
    tier: 'Post-trade',
    x: 710,
    y: 286,
    azure: 'Azure Data Explorer over Event Hubs',
    role: 'Spoofing, layering and wash-trade patterns; the regulator asks for the record, so it must exist.',
    protocol: 'Streaming ingest, ad-hoc queries',
    latency: 'Seconds to minutes',
    failure: 'The journal is the evidence: surveillance can be rebuilt from it.',
  },
  {
    id: 'mdd',
    label: 'Market data',
    tier: 'Data & operations',
    x: 940,
    y: 76,
    azure: 'Distributors on AKS plus Event Hubs',
    role: 'Snapshot plus deltas per symbol, conflated per subscriber, sequenced per channel.',
    protocol: 'Binary deltas inside; WebSocket or private circuit outside',
    latency: 'Microseconds inside, tens of milliseconds at the edge',
    failure: 'A gap triggers a retransmit or a snapshot; never a silent hole.',
  },
  {
    id: 'archive',
    label: 'Journal archive',
    tier: 'Data & operations',
    x: 940,
    y: 146,
    azure: 'ADLS Gen2 with immutable policy; Event Hubs capture',
    role: 'Every command, forever: the source of truth for replay, disputes and the regulator.',
    protocol: 'Append-only segments with checksums',
    latency: 'Asynchronous; the local journal is the fast one',
    failure: 'Immutability plus a second region copy; this is the data you cannot lose.',
  },
  {
    id: 'reference',
    label: 'Reference data',
    tier: 'Data & operations',
    x: 940,
    y: 216,
    azure: 'Azure SQL plus a versioned cache',
    role: 'Tick sizes, bands, symbol states, halts and calendars. A change invalidates a risk check, not a book.',
    protocol: 'Versioned snapshot, pushed to risk and to the engine',
    latency: 'Seconds to propagate, deliberately',
    failure: 'Versioned: a bad change rolls back by version.',
  },
  {
    id: 'monitor',
    label: 'Observability',
    tier: 'Data & operations',
    x: 940,
    y: 286,
    azure: 'Azure Monitor, Managed Prometheus, Grafana, Sentinel',
    role: 'Per-symbol latency, ring depth, digest mismatches, risk rejects and the audit trail of operator actions.',
    protocol: 'Metrics, traces, structured logs',
    latency: 'Not on the trading path, on purpose',
    failure: 'Local buffers; losing telemetry must never stop trading.',
  },
  {
    id: 'regionB',
    label: 'Region B cluster',
    tier: 'Data & operations',
    x: 940,
    y: 356,
    azure: 'A second region, same footprint, warm',
    role: 'Geo-redundancy. The standby region receives the journal asynchronously and can be promoted.',
    protocol: 'Journal shipping, replicated reference data',
    latency: 'Cross-region: tens of milliseconds, and that is the RPO',
    failure: 'A region loss is a DNS and Front Door change plus a replay, not a restore from backup.',
  },
  {
    id: 'analytics',
    label: 'Trade analytics',
    tier: 'Data & operations',
    x: 940,
    y: 426,
    azure: 'Azure Data Explorer and Synapse',
    role: 'Venue quality, fill rates, latency distributions and the numbers used to plan capacity.',
    protocol: 'Streaming and batch',
    latency: 'Minutes',
    failure: 'Rebuilt from the archive; no customer impact.',
  },
];

export interface EdgeSpec {
  from: string;
  to: string;
  kind: 'hot' | 'market-data' | 'private' | 'replication' | 'off-path';
  label?: string;
}

export const EDGES: EdgeSpec[] = [
  { from: 'mobile', to: 'frontdoor', kind: 'hot', label: 'TLS' },
  { from: 'web', to: 'frontdoor', kind: 'hot' },
  { from: 'fix', to: 'gateway', kind: 'hot', label: 'session' },
  { from: 'colo', to: 'gateway', kind: 'private', label: 'ExpressRoute' },
  { from: 'frontdoor', to: 'gateway', kind: 'hot' },
  { from: 'frontdoor', to: 'wsedge', kind: 'market-data' },
  { from: 'traffic', to: 'frontdoor', kind: 'off-path', label: 'health' },
  { from: 'sessions', to: 'gateway', kind: 'off-path', label: 'entitlement' },
  { from: 'gateway', to: 'risk', kind: 'hot' },
  { from: 'risk', to: 'sequencer', kind: 'hot' },
  { from: 'reference', to: 'risk', kind: 'off-path', label: 'bands' },
  { from: 'sequencer', to: 'engineA', kind: 'hot' },
  { from: 'sequencer', to: 'engineB', kind: 'hot' },
  { from: 'sequencer', to: 'standby', kind: 'replication', label: 'same sequence' },
  { from: 'sequencer', to: 'auction', kind: 'hot' },
  { from: 'engineA', to: 'capture', kind: 'off-path' },
  { from: 'engineB', to: 'capture', kind: 'off-path' },
  { from: 'capture', to: 'clearing', kind: 'off-path' },
  { from: 'capture', to: 'positions', kind: 'off-path' },
  { from: 'clearing', to: 'surveillance', kind: 'off-path' },
  { from: 'engineA', to: 'mdd', kind: 'market-data' },
  { from: 'engineB', to: 'mdd', kind: 'market-data' },
  { from: 'mdd', to: 'wsedge', kind: 'market-data' },
  { from: 'wsedge', to: 'retail-feed', kind: 'market-data' },
  { from: 'sequencer', to: 'archive', kind: 'off-path', label: 'journal' },
  { from: 'archive', to: 'standby', kind: 'replication', label: 'replay' },
  { from: 'sequencer', to: 'regionB', kind: 'replication', label: 'journal ship' },
  { from: 'sequencer', to: 'monitor', kind: 'off-path' },
  { from: 'gateway', to: 'monitor', kind: 'off-path' },
  { from: 'capture', to: 'analytics', kind: 'off-path' },
  { from: 'surveillance', to: 'analytics', kind: 'off-path' },
];

export interface ScenarioStep {
  text: string;
  nodes: string[];
}

export interface Scenario {
  id: string;
  label: string;
  blurb: string;
  steps: ScenarioStep[];
}

export const SCENARIOS: Scenario[] = [
  {
    id: 'retail-order',
    label: '1 · A retail order, end to end',
    blurb: 'The path every order takes, and where the latency actually goes.',
    steps: [
      {
        text: 'The app signs the order and sends it over TLS. Front Door terminates, applies WAF rules and routes to the nearest healthy gateway.',
        nodes: ['mobile', 'frontdoor'],
      },
      {
        text: 'The gateway authenticates the session, checks the firm is entitled to this symbol and stamps a client order id so a retry can be deduplicated. It holds no state: a second instance can take the next request.',
        nodes: ['sessions', 'gateway'],
      },
      {
        text: 'Pre-trade risk checks size, notional and the price band against the last trade. A fat finger dies here, in microseconds, before it can move a market.',
        nodes: ['risk'],
      },
      {
        text: 'The command is sequenced and appended to the journal. That sequence number is the order’s position in the only stream that matters.',
        nodes: ['sequencer'],
      },
      {
        text: 'One thread applies it to the book, emitting fills and a market data delta. The same command goes to the standby, which produces the same state and publishes nothing.',
        nodes: ['engineA', 'standby'],
      },
      {
        text: 'The ack returns to the client and the fill is written to trade capture. Clearing and settlement happen off the hot path, on their own clock.',
        nodes: ['capture'],
      },
      {
        text: 'A delta goes to every subscriber entitled to the symbol. The fan-out, not the matching, is where this system is large.',
        nodes: ['mdd', 'wsedge', 'retail-feed'],
      },
    ],
  },
  {
    id: 'market-data',
    label: '2 · Market data fan-out',
    blurb: 'Why the data tier, not the engine, sets the size of the system.',
    steps: [
      {
        text: 'Every fill and every book change leaves the engine as a delta with a sequence number. Nothing republishes the whole book per trade.',
        nodes: ['engineA', 'mdd'],
      },
      {
        text: 'The distributor keeps the latest value per symbol and conflates. A consumer that cannot keep up gets the newest price, not a backlog of intermediate ones.',
        nodes: ['mdd'],
      },
      {
        text: 'Retail sessions get a conflated top of book; professional sessions get depth. Same source, different entitlement, different cost.',
        nodes: ['wsedge', 'mobile', 'web'],
      },
      {
        text: 'A consumer that notices a sequence hole asks for a gap fill or a fresh snapshot. A silent hole in a feed is worse than a visible delay.',
        nodes: ['retail-feed', 'mdd'],
      },
      {
        text: 'Colocated clients take the raw feed over a private circuit. The public edge is for the clients who do not measure microseconds for a living.',
        nodes: ['colo', 'fix'],
      },
    ],
  },
  {
    id: 'engine-failover',
    label: '3 · Engine failover (hot-hot)',
    blurb: 'A crash-stop engine with a standby that is already at the same sequence.',
    steps: [
      {
        text: 'The standby applies the same commands in the same order and compares its digest with the primary. Equality is the continuous proof that a promotion is safe.',
        nodes: ['standby', 'engineA'],
      },
      {
        text: 'The primary’s host stops answering. The supervisor promotes the standby: the sequence continues from the journal, never from zero, and the book is not rebuilt.',
        nodes: ['engineB', 'sequencer'],
      },
      {
        text: 'Sessions reconnect with their last sequence and ask what they missed. The gap fill comes from the journal, so an order is never answered twice.',
        nodes: ['gateway', 'sessions'],
      },
      {
        text: 'A new standby is built by replaying the archive and then catching up live. It is a follower until its digest matches.',
        nodes: ['archive', 'standby'],
      },
      {
        text: 'The venue was down for a promotion, not for a rebuild: that is the difference between hundreds of milliseconds and ten minutes.',
        nodes: ['monitor'],
      },
    ],
  },
  {
    id: 'region-failover',
    label: '4 · Regional failover',
    blurb: 'Geo-redundancy for a system whose state is a log, not a database.',
    steps: [
      {
        text: 'Front Door and Traffic Manager mark region A unhealthy and send new sessions to region B. The decision is probe-driven, not human-driven.',
        nodes: ['traffic', 'frontdoor', 'regionB'],
      },
      {
        text: 'Region B’s engines are warm: the journal was shipped asynchronously, so the RPO is the shipping lag — seconds — not a backup window.',
        nodes: ['regionB', 'sequencer'],
      },
      {
        text: 'Orders that were never journaled are lost. Clients are told which sequence numbers are gone and re-submit; silently replaying them would risk duplicate fills.',
        nodes: ['gateway', 'sequencer'],
      },
      {
        text: 'Trade capture and clearing are the record of what happened. Reconciliation closes the gap before settlement, which is why it is a separate, slower path.',
        nodes: ['capture', 'clearing'],
      },
      {
        text: 'Region A returns as the standby and must not accept a single order until its digest matches the new primary.',
        nodes: ['monitor', 'standby'],
      },
    ],
  },
  {
    id: 'back-pressure',
    label: '5 · Back-pressure at the open',
    blurb: 'Shed, throttle or queue: the design only ever chooses the first two.',
    steps: [
      {
        text: 'A burst arrives above what one engine thread can match. Nothing is lost yet: the ring starts to fill.',
        nodes: ['gateway', 'sequencer'],
      },
      {
        text: 'The gateway sheds and answers with a retry. A rejection is a fact the client can act on; a growing queue is a latency problem hidden from everyone.',
        nodes: ['gateway'],
      },
      {
        text: 'Risk throttles the noisiest session first, so one client cannot starve the venue. Throttles are per session and per firm, not global.',
        nodes: ['risk'],
      },
      {
        text: 'Market data is conflated harder: the clients still being served see fewer updates, not stale ones.',
        nodes: ['mdd', 'wsedge'],
      },
      {
        text: 'The capacity plan says which symbols need their own shard. The fix is a new shard, not a bigger queue.',
        nodes: ['monitor'],
      },
    ],
  },
  {
    id: 'kill-switch',
    label: '6 · Fat finger and the kill switch',
    blurb: 'The controls that exist so a bad minute does not become a bad day.',
    steps: [
      {
        text: 'A price far from the last trade arrives. The band check rejects it before sequencing: the book never sees it.',
        nodes: ['risk'],
      },
      {
        text: 'An operator flips the per-symbol kill switch. Every new order is rejected and every cancel still works — a client must always be able to get out.',
        nodes: ['monitor', 'sequencer', 'gateway'],
      },
      {
        text: 'Positions are marked and the risk book is reconciled from the trade log; the cache is never trusted over the log.',
        nodes: ['positions', 'capture'],
      },
      {
        text: 'Surveillance replays the journal for the period. The switch is the control; the immutable record is the evidence.',
        nodes: ['archive', 'surveillance'],
      },
    ],
  },
];

export function nodeById(id: string): NodeSpec | undefined {
  return NODES.find((node) => node.id === id);
}

export function edgeKey(edge: EdgeSpec): string {
  return `${edge.from}->${edge.to}`;
}

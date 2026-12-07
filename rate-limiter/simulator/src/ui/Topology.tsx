import type { Config, Metrics } from '../engine/types';
import type { Summary } from '../engine/challenges';
import { n, ms } from '../engine/format';

interface Props {
  metrics: Metrics;
  summary: Summary;
  cfg: Config;
}

const COLOR = {
  edge: '#4c8dff',
  gw: '#8b7bf0',
  compute: '#22b8a6',
  data: '#f0a13a',
  async: '#b46bf0',
};

function Tier(props: {
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  title: string;
  sub: string;
  denied?: number;
}) {
  return (
    <g>
      <rect
        x={props.x}
        y={props.y}
        width={props.w}
        height={props.h}
        rx={10}
        fill={props.color}
        fillOpacity={0.12}
        stroke={props.color}
        strokeOpacity={0.7}
        strokeWidth={1.2}
      />
      <text x={props.x + props.w / 2} y={props.y + 24} textAnchor="middle" fill="#e9efff" fontSize={12.5} fontWeight={600}>
        {props.title}
      </text>
      <text x={props.x + props.w / 2} y={props.y + 41} textAnchor="middle" fill="#93a4cc" fontSize={10}>
        {props.sub}
      </text>
      {props.denied !== undefined && (
        <text x={props.x + props.w / 2} y={props.y + props.h - 12} textAnchor="middle" fill={props.denied > 0 ? '#ff9b9b' : '#6d80a8'} fontSize={10}>
          {'denied ' + n(props.denied)}
        </text>
      )}
    </g>
  );
}

function Arrow(props: { x1: number; y1: number; x2: number; y2: number; label?: string; dashed?: boolean }) {
  return (
    <g>
      <line
        x1={props.x1}
        y1={props.y1}
        x2={props.x2}
        y2={props.y2}
        stroke="#4165a3"
        strokeWidth={1.4}
        strokeDasharray={props.dashed ? '4 4' : undefined}
        markerEnd="url(#arrow)"
      />
      {props.label && (
        <text x={(props.x1 + props.x2) / 2} y={(props.y1 + props.y2) / 2 - 6} textAnchor="middle" fill="#6d80a8" fontSize={9}>
          {props.label}
        </text>
      )}
    </g>
  );
}

export default function Topology({ metrics, summary, cfg }: Props) {
  const denied = metrics.deniedBy;
  return (
    <div className="card">
      <h3>The request path, live</h3>
      <p className="muted">
        Every decision runs through four tiers. The counts are the last second; the deny counts are totals since Reset.
      </p>
      <svg viewBox="0 0 720 270" width="100%" role="img" aria-label="request path">
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#4165a3" />
          </marker>
        </defs>

        <Tier x={10} y={70} w={116} h={84} color={COLOR.edge} title="Front Door" sub={'1,000 / 5 min per IP'} denied={denied.waf_ip} />
        <Tier x={150} y={70} w={116} h={84} color={COLOR.gw} title="Gateway" sub={cfg.gatewayReplicas + ' replicas'} denied={denied.gateway_plan} />
        <Tier
          x={290}
          y={52}
          w={162}
          h={112}
          color={COLOR.compute}
          title="Limiter"
          sub={cfg.pods + ' pods · ' + cfg.algorithm}
          denied={denied.tenant_budget + denied.key_rate + denied.strict_closed}
        />
        <Tier x={476} y={70} w={116} h={84} color={COLOR.data} title="Origin" sub={n(summary.originPerSec) + '/s reaches it'} denied={denied.origin_overloaded} />
        <Tier x={290} y={196} w={162} h={58} color={COLOR.data} title="Redis" sub={n(summary.redisOpsPerSec) + ' ops/s'} />
        <Tier x={476} y={196} w={116} h={58} color={COLOR.async} title="Event Hubs" sub="sampled decisions" />
        <Tier x={10} y={196} w={256} h={58} color={COLOR.async} title="Demand" sub={n(summary.decisionsPerSec) + '/s · ' + n(summary.allowedPerSec) + ' allowed'} />

        <Arrow x1={126} y1={112} x2={148} y2={112} />
        <Arrow x1={266} y1={112} x2={288} y2={112} />
        <Arrow x1={452} y1={112} x2={474} y2={112} />
        <Arrow x1={371} y1={164} x2={371} y2={194} label="EVALSHA" />
        <Arrow x1={452} y1={225} x2={474} y2={225} dashed />
        <Arrow x1={136} y1={196} x2={136} y2={156} dashed />

        <text x={330} y={248} textAnchor="middle" fill="#8fa2cc" fontSize={10.5}>
          {'lease bound ' + ms(sim(metrics, cfg)) + ' over-admission worst case'}
        </text>
      </svg>
      <div className="legend">
        <span><i style={{ background: COLOR.edge }} />edge / WAF</span>
        <span><i style={{ background: COLOR.gw }} />gateway (tier 1)</span>
        <span><i style={{ background: COLOR.compute }} />limiter (tier 2)</span>
        <span><i style={{ background: COLOR.data }} />state and origin</span>
        <span><i style={{ background: COLOR.async }} />async and demand</span>
      </div>
      <p className="note">
        Tier 1 counts per gateway replica, so {cfg.gatewayReplicas} replicas admit up to {cfg.gatewayReplicas}× its configured limit.
        Tier 2 is the authority: it holds the tenant budget, and the lease is what keeps it off the network.
      </p>
    </div>
  );
}

/** The bounded worst case, in milliseconds of the tenant's contract. */
function sim(_metrics: Metrics, cfg: Config): number {
  const servingPods = Math.max(1, Math.min(cfg.pods, 8));
  const lease = Math.max(1, Math.round((2 * cfg.tenantRate) / servingPods));
  return (servingPods * lease * 1000) / Math.max(1, cfg.tenantRate);
}

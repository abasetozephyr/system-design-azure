import type { Config, TickRow } from '../engine/types';
import { n } from '../engine/format';

interface Props {
  history: TickRow[];
  cfg: Config;
}

function Spark(props: {
  rows: TickRow[];
  pick: (row: TickRow) => [number, number];
  max: number;
  colorA: string;
  colorB: string;
  labelA: string;
  labelB: string;
  title: string;
  caption: string;
}) {
  const rows = props.rows.slice(-120);
  const width = 320;
  const height = 54;
  const step = rows.length > 0 ? width / rows.length : width;
  const scale = (v: number) => height - Math.min(1, v / Math.max(1, props.max)) * height;

  return (
    <div style={{ marginBottom: 12 }}>
      <div className="head" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: '#8fa2cc', marginBottom: 4 }}>
        <span>{props.title}</span>
        <span>
          <span style={{ color: props.colorA }}>■ {props.labelA}</span>{' '}
          <span style={{ color: props.colorB }}>■ {props.labelB}</span>
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} preserveAspectRatio="none" role="img" aria-label={props.title}>
        <rect x={0} y={0} width={width} height={height} fill="#0b1226" />
        {rows.map((row, i) => {
          const [a, b] = props.pick(row);
          const x = i * step;
          const ya = scale(a + b);
          const yb = scale(a);
          return (
            <g key={row.t + '-' + i}>
              <rect x={x} y={ya} width={Math.max(1, step - 0.4)} height={height - ya} fill={props.colorB} opacity={0.85} />
              <rect x={x} y={yb} width={Math.max(1, step - 0.4)} height={ya - yb} fill={props.colorA} opacity={0.9} />
            </g>
          );
        })}
      </svg>
      <div style={{ fontSize: 10.5, color: '#5c6d93', marginTop: 2 }}>{props.caption}</div>
    </div>
  );
}

export default function Charts({ history, cfg }: Props) {
  const last = history[history.length - 1];
  const peak = history.slice(-120).reduce((a, r) => Math.max(a, r.decisions + r.denied), 1);
  const opsPeak = history.slice(-120).reduce((a, r) => Math.max(a, r.redisOps), 1);

  return (
    <div className="card">
      <h3>What the fleet is doing</h3>
      <Spark
        rows={history}
        title="Decisions per tick"
        pick={(row) => [row.allowed, row.denied]}
        max={peak}
        colorA="#38d39f"
        colorB="#ff7a7a"
        labelA="allowed"
        labelB="denied"
        caption={'last ' + history.length + ' ticks · ' + (last ? n(last.allowed + last.denied) + ' decisions in the last tick' : 'run the lab')}
      />
      <Spark
        rows={history}
        title="Redis ops per tick"
        pick={(row) => [row.redisOps, 0]}
        max={opsPeak}
        colorA="#5ac8fa"
        colorB="#5ac8fa"
        labelA="ops"
        labelB=""
        caption={'lease refills plus strict decisions · cap ' + n(cfg.rps * 0.06) + '/s of decisions would be 6%'}
      />
      <p className="note">
        Denials are red, and a flat green band with a rising red one means the limiter is doing its job:
        the demand grew, and the origin did not.
      </p>
    </div>
  );
}

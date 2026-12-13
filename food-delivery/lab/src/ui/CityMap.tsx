import { CITY, RESTAURANTS } from '../engine/city';
import type { Point } from '../engine/types';

export interface CityMapProps {
  couriers: { pos: Point; active?: boolean; id: number }[];
  customer: Point;
  route?: Point[];
  highlight?: Point | null;
}

/** Simple SVG city: road arterials, restaurants, couriers, customer, route. */
export function CityMap({ couriers, customer, route, highlight }: CityMapProps) {
  const path = route && route.length > 1
    ? `M ${route.map((p) => `${p.x},${p.y}`).join(' L ')}`
    : null;
  return (
    <svg className="city-map" viewBox={`0 0 ${CITY.width} ${CITY.height}`} role="img" aria-label="City map with restaurants, couriers and customer">
      <rect x={0} y={0} width={CITY.width} height={CITY.height} fill="rgba(19,29,51,0.5)" />
      {Array.from({ length: 7 }, (_, i) => (
        <line key={`v${i}`} x1={i * 100} y1={0} x2={i * 100} y2={CITY.height} stroke="#1e2b45" strokeWidth={1} />
      ))}
      {Array.from({ length: 11 }, (_, i) => (
        <line key={`h${i}`} x1={0} y1={i * 100} x2={CITY.width} y2={i * 100} stroke="#1e2b45" strokeWidth={1} />
      ))}
      <line x1={300} y1={0} x2={300} y2={CITY.height} stroke="#2a3c5c" strokeWidth={4} />
      <line x1={700} y1={0} x2={700} y2={CITY.height} stroke="#2a3c5c" strokeWidth={4} />
      <line x1={0} y1={300} x2={CITY.width} y2={300} stroke="#2a3c5c" strokeWidth={4} />
      {highlight ? <circle cx={highlight.x} cy={highlight.y} r={70} fill="rgba(245,181,68,0.10)" stroke="rgba(245,181,68,0.45)" strokeWidth={2} /> : null}
      {path ? <path d={path} fill="none" stroke="#3dd6d0" strokeWidth={3} strokeDasharray="8 6" /> : null}
      {RESTAURANTS.map((r) => (
        <g key={r.name}>
          <rect x={r.pos.x - 9} y={r.pos.y - 9} width={18} height={18} rx={4} fill="#f5b544" opacity={0.9} />
          <text x={r.pos.x} y={r.pos.y + 4} textAnchor="middle" fontSize={11} fill="#0a0d14" fontWeight={700}>R</text>
          <text x={r.pos.x} y={r.pos.y - 16} textAnchor="middle" fontSize={12} fill="#e6eefc">{r.name}</text>
        </g>
      ))}
      <g>
        <circle cx={customer.x} cy={customer.y} r={10} fill="#3dd6d0" />
        <text x={customer.x} y={customer.y + 4} textAnchor="middle" fontSize={11} fill="#0a0d14" fontWeight={700}>You</text>
      </g>
      {couriers.map((c) => (
        <circle key={c.id} cx={c.pos.x} cy={c.pos.y} r={c.active ? 8 : 5} fill={c.active ? '#4ade80' : '#64789a'} opacity={c.active ? 1 : 0.7} />
      ))}
    </svg>
  );
}

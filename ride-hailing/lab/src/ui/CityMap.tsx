import { CITY } from '../engine/city';
import type { CitySim } from '../engine/sim';

const BLOCK = CITY.block;
const ROAD_COUNT_X = Math.round(CITY.width / BLOCK);
const ROAD_COUNT_Y = Math.round(CITY.height / BLOCK);

const STATUS_COLOUR: Record<string, string> = {
  online: '#3dd6d0',
  enroute: '#f5b544',
  ontrip: '#6aa8ff',
  offline: '#3a4652',
};

/**
 * The city as the dispatch shard sees it: roads, driver positions, the open
 * requests and the live legs. Everything drawn here is a value from the
 * simulation, not an illustration of one.
 */
export function CityMap({
  sim,
  focusRequestId,
  showCells = false,
  travelled,
}: {
  sim: CitySim;
  focusRequestId?: number;
  showCells?: boolean;
  /** Optional polylines to draw over the map, for a route or a query ring. */
  travelled?: { points: { x: number; y: number }[]; colour?: string; dashed?: boolean }[];
}) {
  const cells = [...sim.cells.values()];
  const focus = sim.open.find((request) => request.id === focusRequestId);
  const focusTrip = sim.live.find((run) => run.request.id === focusRequestId);

  return (
    <svg
      className="city-map"
      viewBox={`0 0 ${CITY.width} ${CITY.height}`}
      role="img"
      aria-label="The simulated city: roads, drivers, requests and trips"
    >
      <rect x={0} y={0} width={CITY.width} height={CITY.height} fill="#080c12" />

      {showCells
        ? cells.map((cell) => (
            <rect
              key={cell.key}
              x={cell.centre.x - 250}
              y={cell.centre.y - 250}
              width={500}
              height={500}
              fill={cell.surge > 1.15 ? 'rgba(245, 181, 68, 0.12)' : 'rgba(61, 214, 208, 0.05)'}
              stroke="rgba(90, 120, 150, 0.25)"
              strokeWidth={2}
            />
          ))
        : null}

      <g stroke="#16202b" strokeWidth={3}>
        {Array.from({ length: ROAD_COUNT_Y + 1 }, (_, row) => (
          <line
            key={`h-${row}`}
            x1={0}
            y1={row * BLOCK}
            x2={CITY.width}
            y2={row * BLOCK}
            stroke={row % 4 === 0 ? '#1e303d' : '#141d27'}
            strokeWidth={row % 4 === 0 ? 7 : 3}
          />
        ))}
        {Array.from({ length: ROAD_COUNT_X + 1 }, (_, col) => (
          <line
            key={`v-${col}`}
            x1={col * BLOCK}
            y1={0}
            x2={col * BLOCK}
            y2={CITY.height}
            stroke={col % 4 === 0 ? '#1e303d' : '#141d27'}
            strokeWidth={col % 4 === 0 ? 7 : 3}
          />
        ))}
      </g>

      {sim.live.map((run) => (
        <line
          key={`leg-${run.trip.id}`}
          x1={run.from.x}
          y1={run.from.y}
          x2={run.to.x}
          y2={run.to.y}
          stroke={run.phase === 'toPickup' ? 'rgba(245, 181, 68, 0.5)' : 'rgba(106, 168, 255, 0.5)'}
          strokeWidth={8}
          strokeDasharray={run.phase === 'atPickup' ? '14 12' : undefined}
          strokeLinecap="round"
        />
      ))}

      {travelled?.map((line, index) => (
        <polyline
          key={`extra-${index}`}
          points={line.points.map((point) => `${point.x},${point.y}`).join(' ')}
          fill="none"
          stroke={line.colour ?? '#a78bfa'}
          strokeWidth={8}
          strokeDasharray={line.dashed ? '18 14' : undefined}
          strokeLinecap="round"
          opacity={0.85}
        />
      ))}

      {sim.open.map((request) => (
        <g key={`request-${request.id}`}>
          <circle
            cx={request.pos.x}
            cy={request.pos.y}
            r={request.id === focusRequestId ? 70 : 46}
            fill="rgba(167, 139, 250, 0.25)"
            stroke="#a78bfa"
            strokeWidth={request.id === focusRequestId ? 8 : 5}
          />
          <circle cx={request.pos.x} cy={request.pos.y} r={18} fill="#c4b5fd" />
        </g>
      ))}

      {focusTrip ? (
        <g>
          <circle
            cx={focusTrip.to.x}
            cy={focusTrip.to.y}
            r={54}
            fill="none"
            stroke="#4ade80"
            strokeWidth={6}
            strokeDasharray="12 10"
          />
        </g>
      ) : null}

      {focus ? (
        <g>
          <circle cx={focus.pos.x} cy={focus.pos.y} r={110} fill="none" stroke="#a78bfa" strokeWidth={6} opacity={0.5} />
          <circle cx={focus.dropoff.x} cy={focus.dropoff.y} r={70} fill="rgba(74, 222, 128, 0.18)" stroke="#4ade80" strokeWidth={6} />
        </g>
      ) : null}

      {sim.drivers.map((driver) => (
        <g key={`driver-${driver.id}`}>
          <circle
            cx={driver.pos.x}
            cy={driver.pos.y}
            r={driver.id === focusTrip?.driverId ? 62 : 34}
            fill={STATUS_COLOUR[driver.status] ?? '#5b7183'}
            opacity={driver.status === 'online' ? 0.85 : 1}
          />
          {driver.id === focusTrip?.driverId ? (
            <circle
              cx={driver.pos.x}
              cy={driver.pos.y}
              r={110}
              fill="none"
              stroke={STATUS_COLOUR[driver.status] ?? '#5b7183'}
              strokeWidth={6}
              opacity={0.6}
            />
          ) : null}
        </g>
      ))}
    </svg>
  );
}

export function MapLegend() {
  return (
    <div className="map-legend">
      <span>
        <i style={{ background: '#3dd6d0' }} /> idle driver
      </span>
      <span>
        <i style={{ background: '#f5b544' }} /> en route
      </span>
      <span>
        <i style={{ background: '#6aa8ff' }} /> on trip
      </span>
      <span>
        <i style={{ background: '#a78bfa' }} /> request
      </span>
      <span>
        <i style={{ background: '#4ade80' }} /> dropoff
      </span>
      <span>
        <i style={{ background: 'rgba(245, 181, 68, 0.55)' }} /> cell in shortage
      </span>
    </div>
  );
}

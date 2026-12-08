import { useMemo, useState } from 'react';
import {
  BASELINE_CAPACITY,
  costRows,
  modelCapacity,
  modelForRegion,
  type CapacityInputs,
} from '../sim/capacity';
import { fmtCompact, fmtInt, fmtPct } from '../ui/format';
import { Stat } from '../ui/Stat';

const REGION_SHARES = [
  { name: 'Region A (active)', share: 0.45 },
  { name: 'Region B (active)', share: 0.35 },
  { name: 'Region C (warm)', share: 0.2 },
];

export function ScalePage() {
  const [inputs, setInputs] = useState<CapacityInputs>(BASELINE_CAPACITY);
  const model = useMemo(() => modelCapacity(inputs), [inputs]);
  const costs = useMemo(() => costRows(model, inputs), [model, inputs]);
  const monthly = costs.reduce((sum, row) => sum + row.monthly, 0);

  const update = (patch: Partial<CapacityInputs>) =>
    setInputs((previous) => ({ ...previous, ...patch }));

  const concurrentAll = inputs.dau * 12 * inputs.messageBytes * 8 / 1e9;
  const concurrentDistributors = Math.ceil(concurrentAll / 2.5);

  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <div className="eyebrow">Capacity · 500 million users, and what that actually means</div>
          <h1>Scale &amp; geo-redundancy</h1>
          <p className="lede">
            The number that sizes this system is not the user count. It is the peak
            order rate per engine thread, and above it the market data fan-out. Move
            the sliders and watch which one becomes the wall: the arithmetic is the
            same as §3 and §12 of the design document.
          </p>
        </div>
      </div>

      <div className="panel">
        <div className="control-grid controls-wide">
          <label className="range">
            <span>
              Daily active users <strong>{fmtCompact(inputs.dau)}</strong>
            </span>
            <input
              type="range"
              min={50_000_000}
              max={1_000_000_000}
              step={50_000_000}
              value={inputs.dau}
              onChange={(event) => update({ dau: Number(event.target.value) })}
            />
          </label>
          <label className="range">
            <span>
              Orders per user / day <strong>{inputs.ordersPerUserPerDay}</strong>
            </span>
            <input
              type="range"
              min={1}
              max={10}
              step={1}
              value={inputs.ordersPerUserPerDay}
              onChange={(event) => update({ ordersPerUserPerDay: Number(event.target.value) })}
            />
          </label>
          <label className="range">
            <span>
              Open peak factor <strong>{inputs.peakFactor}×</strong>
            </span>
            <input
              type="range"
              min={2}
              max={20}
              step={1}
              value={inputs.peakFactor}
              onChange={(event) => update({ peakFactor: Number(event.target.value) })}
            />
          </label>
          <label className="range">
            <span>
              Engine shards <strong>{inputs.engineShards}</strong>
            </span>
            <input
              type="range"
              min={4}
              max={128}
              step={4}
              value={inputs.engineShards}
              onChange={(event) => update({ engineShards: Number(event.target.value) })}
            />
          </label>
          <label className="range">
            <span>
              Engine capacity <strong>{fmtCompact(inputs.engineCapacity)}/s</strong>
            </span>
            <input
              type="range"
              min={50_000}
              max={500_000}
              step={10_000}
              value={inputs.engineCapacity}
              onChange={(event) => update({ engineCapacity: Number(event.target.value) })}
            />
          </label>
          <label className="range">
            <span>
              Commands per order <strong>{inputs.commandsPerOrder.toFixed(2)}</strong>
            </span>
            <input
              type="range"
              min={1}
              max={3}
              step={0.1}
              value={inputs.commandsPerOrder}
              onChange={(event) => update({ commandsPerOrder: Number(event.target.value) })}
            />
          </label>
          <label className="range">
            <span>
              Live sessions at peak <strong>{fmtPct(inputs.concurrentShare, 2)} of DAU</strong>
            </span>
            <input
              type="range"
              min={0.0005}
              max={0.02}
              step={0.0005}
              value={inputs.concurrentShare}
              onChange={(event) => update({ concurrentShare: Number(event.target.value) })}
            />
          </label>
          <label className="range">
            <span>
              Updates per session <strong>{inputs.updatesPerSession}/s</strong>
            </span>
            <input
              type="range"
              min={1}
              max={30}
              step={1}
              value={inputs.updatesPerSession}
              onChange={(event) => update({ updatesPerSession: Number(event.target.value) })}
            />
          </label>
        </div>
      </div>

      <div className="stat-row">
        <Stat
          label="Orders / day"
          value={fmtCompact(model.ordersPerDay)}
          hint={`peak ${fmtCompact(model.peakOrdersPerSecond)} orders/s`}
        />
        <Stat
          label="Order commands / s"
          value={fmtCompact(model.commandsPerSecond)}
          hint={`${inputs.commandsPerOrder.toFixed(2)} commands per order`}
        />
        <Stat
          label="Per engine"
          value={`${fmtCompact(model.perEngine)}/s`}
          hint={`${fmtPct(model.utilization, 0)} of one thread`}
          tone={
            model.status === 'comfortable' ? 'good' : model.status === 'hot' ? 'warn' : 'bad'
          }
        />
        <Stat
          label="Shards needed"
          value={fmtInt(model.shardsNeeded)}
          hint={`at ${fmtPct(inputs.targetUtilization, 0)} target · ${model.symbolsPerShard} symbols each`}
        />
        <Stat
          label="Hot symbol"
          value={`${fmtCompact(model.hotSymbolRate)}/s`}
          hint="top 1% of names take a quarter of the flow"
        />
        <Stat
          label="Live sessions"
          value={fmtCompact(model.sessions)}
          hint={`${fmtInt(inputs.updatesPerSession)} conflated updates/s each`}
        />
      </div>

      <div className="verdict" data-status={model.status === 'comfortable' ? 'ok' : 'over'}>
        <strong>
          {model.status === 'comfortable'
            ? 'Inside the design point'
            : model.status === 'hot'
              ? 'At the knee'
              : 'Over one thread'}
        </strong>
        <span>{model.verdict}</span>
      </div>

      <div className="scale-grid">
        <div className="panel">
          <div className="panel-head">
            <span className="eyebrow">Market data is the wall</span>
            <span className="panel-note">not order entry</span>
          </div>
          <div className="big-number">{model.mdMessagesPerSecond.toFixed(0)}</div>
          <p className="panel-note">messages per second after conflation, across every session.</p>
          <div className="formula-grid">
            <div>
              <span>Egress</span>
              <code>
                {model.mdMessagesPerSecond.toFixed(0)} × {inputs.messageBytes} B × 8 = {model.mdGbps.toFixed(0)} Gbps
              </code>
            </div>
            <div>
              <span>Distributors</span>
              <code>
                ceil({model.mdGbps.toFixed(0)} / 2.5 Gbps) = {model.distributors}
              </code>
            </div>
            <div>
              <span>Order commands</span>
              <code>{fmtCompact(model.commandsPerSecond)}/s, {((model.commandsPerSecond / model.mdMessagesPerSecond) * 100).toFixed(1)}% of the data</code>
            </div>
            <div>
              <span>Journal</span>
              <code>
                {model.journalMbPerSecond.toFixed(1)} MB/s · {model.journalTbPerDay.toFixed(1)} TB/day
              </code>
            </div>
          </div>
          <p className="panel-note">
            This is why the design splits the data tier from the trading core. One
            is a fan-out problem with a thousand cheap answers; the other is a
            single-thread problem with one hard answer.
          </p>
        </div>

        <div className="panel">
          <div className="panel-head">
            <span className="eyebrow">Three regions, sized for losing one</span>
            <span className="panel-note">N+1 per shard, 2 replicas</span>
          </div>
          <table className="data-table">
            <thead>
              <tr>
                <th>Region</th>
                <th>Share</th>
                <th>Commands/s</th>
                <th>Sessions</th>
                <th>Engine replicas</th>
              </tr>
            </thead>
            <tbody>
              {REGION_SHARES.map((region) => {
                const sized = modelForRegion(model, region.share);
                const replicas = Math.ceil(model.shardsNeeded * region.share) * 2;
                return (
                  <tr key={region.name}>
                    <td>{region.name}</td>
                    <td>{Math.round(region.share * 100)}%</td>
                    <td>{fmtCompact(sized.commandsPerSecond)}</td>
                    <td>{fmtCompact(sized.sessions)}</td>
                    <td>{replicas}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="panel-note">
            Geo-redundancy here is not a warm copy of a database. Each region runs
            its own engines for its own symbols, and the standby for each shard is
            in another availability zone. A region failure is a routing change and a
            journal replay, with the RPO equal to the shipping lag.
          </p>
          <div className="formula-grid">
            <div>
              <span>Engine memory</span>
              <code>
                {inputs.engineShards} × {inputs.replicas} × {inputs.bookMemoryMb} MB = {model.engineMemoryGb.toFixed(1)} GB
              </code>
            </div>
            <div>
              <span>Per shard</span>
              <code>
                {model.symbolsPerShard} symbols × {inputs.bookMemoryMb} MB headroom
              </code>
            </div>
            <div>
              <span>Sessions / gateway pod</span>
              <code>
                {fmtCompact(Math.ceil(model.sessions / Math.max(4, Math.ceil(model.sessions / 40_000))))} at 40k per pod
              </code>
            </div>
            <div>
              <span>Failover</span>
              <code>zone 300 ms · engine 60 ms · region 5–15 min</code>
            </div>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <span className="eyebrow">500 million users is not 500 million concurrent users</span>
          <span className="panel-note">the distinction that decides the bill</span>
        </div>
        <p>
          A daily active user places three orders a day and closes the app. The peak
          concurrency in the model is {fmtPct(inputs.concurrentShare, 2)} of them —
          about {fmtCompact(model.sessions)} live sessions, which is already a very
          large WebSocket estate. If all {fmtCompact(inputs.dau)} held a socket at
          once, the session tier alone would be {fmtCompact(concurrentAll)} Gbps and{' '}
          {fmtInt(concurrentDistributors)} distributors, and no amount of conflation
          makes that a sensible design: the answer is a different product, not a
          bigger cluster.
        </p>
        <p className="panel-note">
          The design plans for the first number and states the second one honestly,
          because "we support 500M concurrent users" is the sentence that gets a
          design approved and then fails at the open.
        </p>
      </div>

      <div className="panel">
        <div className="panel-head">
          <span className="eyebrow">Indicative monthly cost</span>
          <span className="panel-note">a design point, verify on the calculator</span>
        </div>
        <table className="data-table">
          <thead>
            <tr>
              <th>Item</th>
              <th>Quantity</th>
              <th>Monthly</th>
              <th>Why</th>
            </tr>
          </thead>
          <tbody>
            {costs.map((row) => (
              <tr key={row.item}>
                <td>{row.item}</td>
                <td>{row.quantity}</td>
                <td>${fmtInt(row.monthly)}</td>
                <td>{row.note}</td>
              </tr>
            ))}
            <tr className="is-total">
              <td>Total</td>
              <td />
              <td>${fmtInt(monthly)}</td>
              <td>before commitments and reserved instances</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>Why symbols are the shard key</h3>
          <p>
            An order touches exactly one book. That makes the symbol the natural
            partition: no cross-shard transaction on the hot path, no distributed
            lock, no two-phase commit. The price is that a hot symbol cannot be
            spread across threads, so capacity is bought by giving it more cores
            and, at the extreme, by splitting one symbol across two books — a design
            decision that breaks the single-writer promise and has to be paid for
            in the matching algorithm.
          </p>
        </div>
        <div className="panel">
          <h3>What the numbers in the document are</h3>
          <p>
            The baseline is {fmtCompact(BASELINE_CAPACITY.dau)} daily users,{' '}
            {BASELINE_CAPACITY.ordersPerUserPerDay} orders each, an 8× open,{' '}
            {BASELINE_CAPACITY.engineShards} shards and a 200k commands/s engine
            thread. The same numbers appear in §3 (estimation), §12 (market data),
            §16 (cost) and in the Azure design. Change one here and the document
            needs the same edit — that is what makes the kit self-consistent
            instead of a set of slides.
          </p>
        </div>
      </div>
    </section>
  );
}

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  dominates,
  equal,
  increment,
  merge,
  mergeAll,
  pnAdd,
  pnEqual,
  pnMergeAll,
  pnValue,
  value,
  type GCounter,
  type PNCounter,
  type ReplicaId,
} from '../sim/crdt';
import { formatInt } from '../data/tiers';

interface ReplicaDef {
  id: ReplicaId;
  name: string;
  short: string;
  city: string;
}

const REPLICAS: readonly ReplicaDef[] = [
  { id: 'eu', name: 'West Europe', short: 'EU', city: 'Amsterdam' },
  { id: 'us', name: 'East US 2', short: 'US', city: 'Virginia' },
  { id: 'apac', name: 'Southeast Asia', short: 'APAC', city: 'Singapore' },
];

const INITIAL_VECTOR: GCounter = { eu: 12_408, us: 8_951, apac: 5_127 };

function nameOf(id: string): string {
  return REPLICAS.find((replica) => replica.id === id)?.short ?? id;
}

function freshCounters(): Record<string, GCounter> {
  return Object.fromEntries(
    REPLICAS.map((replica) => [replica.id, { ...INITIAL_VECTOR }]),
  );
}

function freshIsolation(): Record<string, boolean> {
  return Object.fromEntries(REPLICAS.map((replica) => [replica.id, false]));
}

function mergeConnected(
  counters: Record<string, GCounter>,
  isolated: Record<string, boolean>,
): { next: Record<string, GCounter>; changed: boolean; checkpoint: GCounter | null } {
  const connected = REPLICAS.map((replica) => replica.id).filter(
    (id) => !isolated[id],
  );
  const groups: string[][] = connected.length > 0 ? [connected] : [];
  for (const replica of REPLICAS) {
    if (isolated[replica.id]) groups.push([replica.id]);
  }

  const next = { ...counters };
  let changed = false;
  let checkpoint: GCounter | null = null;

  for (const [index, group] of groups.entries()) {
    if (group.length < 2) continue;
    const merged = mergeAll(group.map((id) => counters[id]));
    if (index === 0) checkpoint = merged;
    for (const id of group) {
      if (!equal(next[id], merged)) {
        next[id] = merged;
        changed = true;
      }
    }
  }

  return { next, changed, checkpoint };
}

/* ------------------------------------------------------------------ */
/* G-Counter                                                           */
/* ------------------------------------------------------------------ */

type Tone = 'info' | 'warn' | 'good';

interface LogEntry {
  id: number;
  text: string;
  tone: Tone;
}

interface GState {
  counters: Record<string, GCounter>;
  lastMerged: GCounter;
  isolated: Record<string, boolean>;
  pulse: number;
  seq: number;
  log: LogEntry[];
}

type GAction =
  | { type: 'increment'; id: string; by: number }
  | { type: 'isolate'; id: string }
  | { type: 'sync' }
  | { type: 'heal' }
  | { type: 'replay' }
  | { type: 'demo' }
  | { type: 'reset' };

function gInitialState(): GState {
  return {
    counters: freshCounters(),
    lastMerged: { ...INITIAL_VECTOR },
    isolated: freshIsolation(),
    pulse: 0,
    seq: 0,
    log: [
      {
        id: 0,
        text: 'Three replicas converged. Isolate one and write to both sides.',
        tone: 'info',
      },
    ],
  };
}

function withLog(state: GState, text: string, tone: Tone = 'info') {
  const seq = state.seq + 1;
  return {
    seq,
    log: [{ id: seq, text, tone }, ...state.log].slice(0, 5),
  };
}

function gReducer(state: GState, action: GAction): GState {
  switch (action.type) {
    case 'increment': {
      const counters = {
        ...state.counters,
        [action.id]: increment(state.counters[action.id], action.id, action.by),
      };
      return {
        ...state,
        counters,
        ...withLog(
          state,
          `+${formatInt(action.by)} in ${nameOf(action.id)} — local until merged`,
        ),
      };
    }
    case 'isolate': {
      const isolated = {
        ...state.isolated,
        [action.id]: !state.isolated[action.id],
      };
      return {
        ...state,
        isolated,
        ...withLog(
          state,
          isolated[action.id]
            ? `${nameOf(action.id)} isolated — writes stop propagating`
            : `${nameOf(action.id)} reconnected — merge to catch up`,
          'warn',
        ),
      };
    }
    case 'sync': {
      const merged = mergeConnected(state.counters, state.isolated);
      if (!merged.changed) return state;
      return {
        ...state,
        counters: merged.next,
        lastMerged: merged.checkpoint ?? state.lastMerged,
        pulse: state.pulse + 1,
        ...withLog(
          state,
          `merged · total ${formatInt(value(mergeAll(Object.values(merged.next))))}`,
          'good',
        ),
      };
    }
    case 'heal': {
      const isolated = freshIsolation();
      const merged = mergeConnected(state.counters, isolated);
      return {
        ...state,
        counters: merged.next,
        lastMerged: mergeAll(Object.values(merged.next)),
        isolated,
        pulse: state.pulse + 1,
        ...withLog(state, 'network healed — every replica merges both sides', 'good'),
      };
    }
    case 'replay': {
      const connected = REPLICAS.filter(
        (replica) => !state.isolated[replica.id],
      );
      if (connected.length === 0) {
        return {
          ...state,
          ...withLog(
            state,
            'all replicas are partitioned — the duplicate has no path',
            'warn',
          ),
        };
      }

      // A duplicate can only go to a replica that already contains the
      // checkpoint. Sending it to an isolated replica leaks across the
      // partition; sending it to a lagging one is a catch-up, not a replay.
      const targets = connected.filter((replica) =>
        dominates(state.counters[replica.id], state.lastMerged),
      );
      if (targets.length === 0) {
        return {
          ...state,
          ...withLog(
            state,
            'the connected replicas are behind the last merged state — merge first',
            'warn',
          ),
        };
      }

      const counters = { ...state.counters };
      for (const replica of targets) {
        counters[replica.id] = merge(
          counters[replica.id],
          state.lastMerged,
        );
      }
      const before = value(mergeAll(Object.values(state.counters)));
      const after = value(mergeAll(Object.values(counters)));
      const behind = connected.length - targets.length;
      return {
        ...state,
        counters,
        pulse: state.pulse + 1,
        ...withLog(
          state,
          `replayed a duplicate to ${targets.length} connected replica${targets.length === 1 ? '' : 's'}${behind > 0 ? ` · ${behind} still catching up` : ''} — global total ${formatInt(before)} → ${formatInt(after)} (Δ${after - before})`,
          'good',
        ),
      };
    }
    case 'demo': {
      const counters = { ...state.counters };
      counters.eu = increment(counters.eu, 'eu', 1_000);
      counters.us = increment(counters.us, 'us', 500);
      return {
        ...state,
        counters,
        isolated: { ...state.isolated, eu: true },
        ...withLog(
          state,
          'partitioned EU · EU +1,000 and US +500 written concurrently',
          'warn',
        ),
      };
    }
    case 'reset':
      return gInitialState();
  }
}

function GCounterPanel() {
  const [state, dispatch] = useReducer(gReducer, undefined, gInitialState);
  const [auto, setAuto] = useState(true);
  const timers = useRef<number[]>([]);

  const schedule = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timers.current = timers.current.filter((timer) => timer !== id);
      fn();
    }, ms);
    timers.current.push(id);
  }, []);

  useEffect(
    () => () => {
      for (const timer of timers.current) window.clearTimeout(timer);
    },
    [],
  );

  useEffect(() => {
    if (!auto) return;
    const timer = window.setInterval(() => dispatch({ type: 'sync' }), 2_400);
    return () => window.clearInterval(timer);
  }, [auto]);

  const bump = (id: string, by: number) => {
    dispatch({ type: 'increment', id, by });
    schedule(() => dispatch({ type: 'sync' }), 750);
  };

  const runDemo = () => {
    dispatch({ type: 'demo' });
    schedule(() => dispatch({ type: 'heal' }), 2_100);
  };

  const mergedAll = useMemo(
    () => mergeAll(REPLICAS.map((replica) => state.counters[replica.id])),
    [state.counters],
  );
  const mergedValue = value(mergedAll);
  const diverged = REPLICAS.filter(
    (replica) => !equal(state.counters[replica.id], mergedAll),
  ).length;

  const a = state.counters.eu;
  const b = state.counters.us;
  const c = state.counters.apac;
  const laws = [
    { name: 'Commutative', formula: 'merge(a,b) = merge(b,a)', ok: equal(merge(a, b), merge(b, a)) },
    { name: 'Associative', formula: 'merge(merge(a,b),c) = merge(a,merge(b,c))', ok: equal(merge(merge(a, b), c), merge(a, merge(b, c))) },
    { name: 'Idempotent', formula: 'merge(a,a) = a', ok: equal(merge(a, a), a) },
  ];

  return (
    <div className="lab">
      <div className="lab-top">
        <div>
          <div className="eyebrow">G-Counter · 3 replicas · no coordinator</div>
          <h3>Write locally. Merge by max. Publish the sum.</h3>
        </div>
        <div className="lab-actions">
          <button type="button" className="btn btn--primary" onClick={runDemo}>
            Run partition demo
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => dispatch({ type: 'replay' })}
          >
            Replay a duplicate
          </button>
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => dispatch({ type: 'reset' })}
          >
            Reset
          </button>
        </div>
      </div>

      <div className="replica-grid">
        {REPLICAS.map((replica) => {
          const counter = state.counters[replica.id];
          const behind = mergedValue - value(counter);
          const isolated = state.isolated[replica.id];
          return (
            <article
              key={replica.id}
              className="replica"
              data-replica={replica.id}
              data-isolated={isolated}
            >
              <header className="replica-head">
                <span className="replica-dot" />
                <div className="replica-id">
                  <span className="replica-name">{replica.name}</span>
                  <span className="replica-sub">
                    {replica.city} · {isolated ? 'partitioned' : 'connected'}
                  </span>
                </div>
                <button
                  type="button"
                  className="mini-btn"
                  aria-pressed={isolated}
                  onClick={() => dispatch({ type: 'isolate', id: replica.id })}
                >
                  {isolated ? 'Reconnect' : 'Isolate'}
                </button>
              </header>

              <div className="replica-total">{formatInt(value(counter))}</div>
              <div className={`replica-note ${behind > 0 ? 'is-behind' : ''}`}>
                {behind > 0
                  ? `missing ${formatInt(behind)} · merge pending`
                  : 'up to date'}
              </div>

              <div className="vector">
                {REPLICAS.map((peer) => (
                  <span
                    key={peer.id}
                    className={`vector-chip ${peer.id === replica.id ? 'is-own' : ''}`}
                  >
                    {peer.short} {formatInt(counter[peer.id] ?? 0)}
                  </span>
                ))}
              </div>

              <div className="replica-actions">
                <button type="button" onClick={() => bump(replica.id, 1)}>
                  +1
                </button>
                <button type="button" onClick={() => bump(replica.id, 100)}>
                  +100
                </button>
                <button type="button" onClick={() => bump(replica.id, 1_000)}>
                  +1k
                </button>
              </div>
            </article>
          );
        })}
      </div>

      <div className="sync-row" aria-hidden="true">
        <div className="sync-bus" />
        {REPLICAS.map((replica) => (
          <div
            key={replica.id}
            className="sync-stub"
            data-cut={state.isolated[replica.id]}
          >
            <span className="sync-line" />
            {!state.isolated[replica.id] && state.pulse > 0 && (
              <span
                key={`${state.pulse}-${replica.id}`}
                className="sync-dot"
              />
            )}
          </div>
        ))}
      </div>

      <div className="merged">
        <div className="merged-main">
          <div className="eyebrow">Merged view · what every replica converges to</div>
          <div className="merged-total">{formatInt(mergedValue)}</div>
          <div className={`merged-status ${diverged > 0 ? 'is-diverged' : ''}`}>
            {diverged > 0
              ? `Diverged — ${diverged} of 3 replicas behind the merge`
              : 'Converged — all three states are equal'}
          </div>
        </div>
        <div className="merged-side">
          <div className="merged-vector">
            {REPLICAS.map((replica) => (
              <span key={replica.id} className="vector-chip">
                {replica.short} {formatInt(mergedAll[replica.id] ?? 0)}
              </span>
            ))}
          </div>
          <div className="merged-formula">
            value = &Sigma; max(EU, US, APAC) per slot
          </div>
        </div>
      </div>

      <div className="lab-grid">
        <div className="panel">
          <div className="eyebrow">Live algebra check</div>
          <ul className="law-list">
            {laws.map((law) => (
              <li key={law.name} data-ok={law.ok}>
                <span className="law-check">{law.ok ? '✓' : '×'}</span>
                <span className="law-name">{law.name}</span>
                <code>{law.formula}</code>
              </li>
            ))}
          </ul>
          <p className="panel-note">
            The checks are computed from the current replica states, not hard-coded.
            Replaying a message cannot change the total because max absorbs it.
          </p>
        </div>

        <div className="panel">
          <div className="eyebrow">Merge log</div>
          <ul className="lab-log">
            {state.log.map((entry) => (
              <li key={entry.id} data-tone={entry.tone}>
                {entry.text}
              </li>
            ))}
          </ul>
          <label className="switch">
            <input
              type="checkbox"
              checked={auto}
              onChange={(event) => setAuto(event.target.checked)}
            />
            <span>Auto-merge every 2.4 s</span>
          </label>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* PN-Counter                                                          */
/* ------------------------------------------------------------------ */

interface PNState {
  counters: Record<string, PNCounter>;
  isolated: Record<string, boolean>;
  pulse: number;
  seq: number;
  log: LogEntry[];
}

type PNAction =
  | { type: 'add'; id: string; by: number }
  | { type: 'isolate'; id: string }
  | { type: 'sync' }
  | { type: 'reset' };

const INITIAL_PN: PNCounter = {
  p: { eu: 9_000, us: 6_500, apac: 4_200 },
  n: { eu: 120, us: 80, apac: 40 },
};

function freshPN(): Record<string, PNCounter> {
  return Object.fromEntries(
    REPLICAS.map((replica) => [
      replica.id,
      { p: { ...INITIAL_PN.p }, n: { ...INITIAL_PN.n } },
    ]),
  );
}

function pnInitialState(): PNState {
  return {
    counters: freshPN(),
    isolated: freshIsolation(),
    pulse: 0,
    seq: 0,
    log: [
      {
        id: 0,
        text: 'Two G-Counters underneath: P for increments, N for decrements.',
        tone: 'info',
      },
    ],
  };
}

function mergeConnectedPN(
  counters: Record<string, PNCounter>,
  isolated: Record<string, boolean>,
): { next: Record<string, PNCounter>; changed: boolean } {
  const connected = REPLICAS.map((replica) => replica.id).filter(
    (id) => !isolated[id],
  );
  const groups: string[][] = connected.length > 0 ? [connected] : [];
  for (const replica of REPLICAS) {
    if (isolated[replica.id]) groups.push([replica.id]);
  }

  const next = { ...counters };
  let changed = false;

  for (const group of groups) {
    if (group.length < 2) continue;
    const merged = pnMergeAll(group.map((id) => counters[id]));
    for (const id of group) {
      if (!pnEqual(next[id], merged)) {
        next[id] = merged;
        changed = true;
      }
    }
  }

  return { next, changed };
}

function pnReducer(state: PNState, action: PNAction): PNState {
  switch (action.type) {
    case 'add': {
      const counters = {
        ...state.counters,
        [action.id]: pnAdd(state.counters[action.id], action.id, action.by),
      };
      return {
        ...state,
        counters,
        seq: state.seq + 1,
        log: [
          {
            id: state.seq + 1,
            text: `${action.by >= 0 ? '+' : ''}${formatInt(action.by)} in ${nameOf(action.id)} — ${action.by >= 0 ? 'P' : 'N'} grows`,
            tone: action.by >= 0 ? 'info' : 'warn',
          } satisfies LogEntry,
          ...state.log,
        ].slice(0, 5),
      };
    }
    case 'isolate': {
      const isolated = {
        ...state.isolated,
        [action.id]: !state.isolated[action.id],
      };
      return {
        ...state,
        isolated,
        seq: state.seq + 1,
        log: [
          {
            id: state.seq + 1,
            text: `${nameOf(action.id)} ${isolated[action.id] ? 'isolated' : 'reconnected'}`,
            tone: 'warn',
          } satisfies LogEntry,
          ...state.log,
        ].slice(0, 5),
      };
    }
    case 'sync': {
      const merged = mergeConnectedPN(state.counters, state.isolated);
      if (!merged.changed) return state;
      const total = pnMergeAll(Object.values(merged.next));
      return {
        ...state,
        counters: merged.next,
        pulse: state.pulse + 1,
        seq: state.seq + 1,
        log: [
          {
            id: state.seq + 1,
            text: `merged · net ${formatInt(pnValue(total))}`,
            tone: 'good',
          } satisfies LogEntry,
          ...state.log,
        ].slice(0, 5),
      };
    }
    case 'reset':
      return pnInitialState();
  }
}

function PNCounterPanel() {
  const [state, dispatch] = useReducer(pnReducer, undefined, pnInitialState);
  const timers = useRef<number[]>([]);

  const schedule = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timers.current = timers.current.filter((timer) => timer !== id);
      fn();
    }, ms);
    timers.current.push(id);
  }, []);

  useEffect(
    () => () => {
      for (const timer of timers.current) window.clearTimeout(timer);
    },
    [],
  );

  const mergedAll = useMemo(
    () => pnMergeAll(REPLICAS.map((replica) => state.counters[replica.id])),
    [state.counters],
  );
  const mergedValue = pnValue(mergedAll);

  const add = (id: string, by: number) => {
    dispatch({ type: 'add', id, by });
    schedule(() => dispatch({ type: 'sync' }), 750);
  };

  return (
    <div className="lab">
      <div className="lab-top">
        <div>
          <div className="eyebrow">PN-Counter · two G-Counters</div>
          <h3>Support decrements without breaking the merge.</h3>
        </div>
        <div className="lab-actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => dispatch({ type: 'reset' })}
          >
            Reset
          </button>
        </div>
      </div>

      <div className="replica-grid">
        {REPLICAS.map((replica) => {
          const counter = state.counters[replica.id];
          const isolated = state.isolated[replica.id];
          const behind = pnValue(mergedAll) - pnValue(counter);
          return (
            <article
              key={replica.id}
              className="replica"
              data-replica={replica.id}
              data-isolated={isolated}
            >
              <header className="replica-head">
                <span className="replica-dot" />
                <div className="replica-id">
                  <span className="replica-name">{replica.name}</span>
                  <span className="replica-sub">
                    {replica.city} · {isolated ? 'partitioned' : 'connected'}
                  </span>
                </div>
                <button
                  type="button"
                  className="mini-btn"
                  aria-pressed={isolated}
                  onClick={() => dispatch({ type: 'isolate', id: replica.id })}
                >
                  {isolated ? 'Reconnect' : 'Isolate'}
                </button>
              </header>

              <div className="replica-total">{formatInt(pnValue(counter))}</div>
              <div className={`replica-note ${behind > 0 ? 'is-behind' : ''}`}>
                {behind > 0 ? `missing ${formatInt(behind)} · merge pending` : 'up to date'}
              </div>
              <div className="vector">
                <span className="vector-chip">P {formatInt(value(counter.p))}</span>
                <span className="vector-chip">N {formatInt(value(counter.n))}</span>
              </div>

              <div className="replica-actions">
                <button type="button" onClick={() => add(replica.id, 100)}>
                  +100
                </button>
                <button type="button" onClick={() => add(replica.id, 10)}>
                  +10
                </button>
                <button type="button" onClick={() => add(replica.id, -100)}>
                  −100
                </button>
              </div>
            </article>
          );
        })}
      </div>

      <div className="sync-row" aria-hidden="true">
        <div className="sync-bus" />
        {REPLICAS.map((replica) => (
          <div
            key={replica.id}
            className="sync-stub"
            data-cut={state.isolated[replica.id]}
          >
            <span className="sync-line" />
            {!state.isolated[replica.id] && state.pulse > 0 && (
              <span key={`${state.pulse}-${replica.id}`} className="sync-dot" />
            )}
          </div>
        ))}
      </div>

      <div className="merged">
        <div className="merged-main">
          <div className="eyebrow">Merged net value</div>
          <div className="merged-total">{formatInt(mergedValue)}</div>
          <div className="merged-status">
            &Sigma;P &minus; &Sigma;N across all three replicas
          </div>
        </div>
        <div className="merged-side">
          <div className="merged-vector">
            <span className="vector-chip">P {formatInt(value(mergedAll.p))}</span>
            <span className="vector-chip">N {formatInt(value(mergedAll.n))}</span>
          </div>
          <div className="merged-formula">net = value(P) &minus; value(N)</div>
        </div>
      </div>

      <div className="lab-grid">
        <div className="panel">
          <div className="eyebrow">Merge log</div>
          <ul className="lab-log">
            {state.log.map((entry) => (
              <li key={entry.id} data-tone={entry.tone}>
                {entry.text}
              </li>
            ))}
          </ul>
        </div>
        <div className="panel panel--warn">
          <div className="eyebrow">The trap</div>
          <p>
            Two partitions can each decrement below zero and merge to a negative
            total. The data type converges; it does not enforce invariants. Never
            use a CRDT counter for a balance, a quota, or a hard rate limit.
          </p>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Tabs                                                                */
/* ------------------------------------------------------------------ */

export function CrdtLab() {
  const [tab, setTab] = useState<'g' | 'pn'>('g');

  return (
    <div className="lab-shell">
      <div className="tabs" role="tablist" aria-label="Counter type">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'g'}
          className={tab === 'g' ? 'is-active' : ''}
          onClick={() => setTab('g')}
        >
          G-Counter · grow only
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'pn'}
          className={tab === 'pn' ? 'is-active' : ''}
          onClick={() => setTab('pn')}
        >
          PN-Counter · with decrements
        </button>
      </div>
      {tab === 'g' ? <GCounterPanel /> : <PNCounterPanel />}
    </div>
  );
}


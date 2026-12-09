import { useEffect, useRef, useState } from 'react';
import { Sim, MAX_RPS, TICK_MS } from './engine/sim';
import { DEFAULTS, PRESETS } from './engine/presets';
import { summarize } from './engine/challenges';
import type { Config } from './engine/types';
import { n } from './engine/format';
import Topology from './ui/Topology';
import Controls from './ui/Controls';
import Charts from './ui/Charts';
import TraceInspector from './ui/TraceInspector';
import RequestBuilder from './ui/RequestBuilder';
import Challenges from './ui/Challenges';

type Tab = 'lab' | 'request' | 'challenges';

export default function App() {
  const [cfg, setCfg] = useState<Config>(DEFAULTS);
  const simRef = useRef<Sim | null>(null);
  if (simRef.current === null) simRef.current = new Sim(DEFAULTS);
  const sim = simRef.current;

  const [, setVersion] = useState(0);
  const [running, setRunning] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [tab, setTab] = useState<Tab>('lab');

  useEffect(() => {
    sim.setConfig(cfg);
  }, [cfg, sim]);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      for (let i = 0; i < speed; i += 1) sim.tick(TICK_MS);
      setVersion((v) => v + 1);
    }, 140);
    return () => window.clearInterval(timer);
  }, [running, speed, sim]);

  const summary = summarize(sim.history, 10);
  const overAdmissionMs = sim.overAdmissionMs;

  const update = (patch: Partial<Config>) => setCfg((current) => ({ ...current, ...patch }));

  const reset = () => {
    sim.reset();
    setVersion((v) => v + 1);
  };

  const applyPreset = (id: string) => {
    const preset = PRESETS.find((p) => p.id === id);
    if (!preset) return;
    sim.reset();
    setCfg({ ...DEFAULTS, ...preset.patch });
    setVersion((v) => v + 1);
  };

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <strong>Rate limiter lab</strong>
          <span>
            WAF → gateway → limiter → Redis → origin · {n(Math.min(cfg.rps, MAX_RPS))} decisions/s · tick {TICK_MS} ms
          </span>
        </div>
        <div className="row-actions">
          <a className="listen" href="../listen/">
            Listen
          </a>
          <button className={running ? 'on' : ''} onClick={() => setRunning((r) => !r)}>
            {running ? 'Pause' : 'Run'}
          </button>
          <button onClick={reset}>Reset</button>
          <select
            value={speed}
            onChange={(e) => setSpeed(Number(e.target.value))}
            style={{ width: 96 }}
            aria-label="simulation speed"
          >
            <option value={1}>1×</option>
            <option value={2}>2×</option>
            <option value={4}>4×</option>
          </select>
        </div>
      </header>

      <div className="tabs">
        <button className={tab === 'lab' ? 'primary' : ''} onClick={() => setTab('lab')}>
          Lab
        </button>
        <button className={tab === 'request' ? 'primary' : ''} onClick={() => setTab('request')}>
          One request
        </button>
        <button className={tab === 'challenges' ? 'primary' : ''} onClick={() => setTab('challenges')}>
          Challenges
        </button>
      </div>

      {tab === 'lab' && (
        <div className="layout">
          <div>
            <Topology metrics={sim.metrics} summary={summary} cfg={cfg} />
            <Charts history={sim.history} cfg={cfg} />
            <TraceInspector traces={sim.traces} />
          </div>
          <div>
            <Controls
              cfg={cfg}
              update={update}
              onPreset={applyPreset}
              overAdmissionMs={overAdmissionMs}
              leaseUnits={sim.leaseUnits}
              servingPods={sim.servingPods}
            />
          </div>
        </div>
      )}

      {tab === 'request' && (
        <div className="layout">
          <div>
            <RequestBuilder sim={sim} cfg={cfg} onChange={() => setVersion((v) => v + 1)} />
          </div>
          <div>
            <TraceInspector traces={sim.traces} />
            <Controls
              cfg={cfg}
              update={update}
              onPreset={applyPreset}
              overAdmissionMs={overAdmissionMs}
              leaseUnits={sim.leaseUnits}
              servingPods={sim.servingPods}
            />
          </div>
        </div>
      )}

      {tab === 'challenges' && (
        <div className="layout">
          <div>
            <Challenges cfg={cfg} summary={summary} overAdmissionMs={overAdmissionMs} />
          </div>
          <div>
            <Controls
              cfg={cfg}
              update={update}
              onPreset={applyPreset}
              overAdmissionMs={overAdmissionMs}
              leaseUnits={sim.leaseUnits}
              servingPods={sim.servingPods}
            />
          </div>
        </div>
      )}
    </div>
  );
}

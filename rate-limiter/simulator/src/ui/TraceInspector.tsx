import { useEffect, useState } from 'react';
import type { Trace } from '../engine/types';
import { ms } from '../engine/format';

interface Props {
  traces: Trace[];
}

export default function TraceInspector({ traces }: Props) {
  const [selected, setSelected] = useState<number | null>(null);

  useEffect(() => {
    if (selected === null && traces.length > 0) setSelected(traces[0].id);
  }, [traces, selected]);

  const trace = traces.find((t) => t.id === selected) ?? traces[0] ?? null;

  return (
    <div className="card">
      <h3>Traces</h3>
      <p className="muted">
        A sample of recent decisions, with every hop and the headers as they would appear on the wire.
      </p>
      <div className="trace-list">
        {traces.length === 0 && <p className="note">Nothing yet. Run the lab, or send one request from the One request tab.</p>}
        {traces.slice(0, 20).map((t) => (
          <button
            key={t.id}
            className={'trace-item' + (trace && trace.id === t.id ? ' on' : '')}
            onClick={() => setSelected(t.id)}
          >
            <span className="tag">#{t.id}</span>
            <span>
              {t.tenant} · {t.strict ? 'strict' : 'lease'} · {t.tier}
            </span>
            <span className={t.allowed ? 'ok' : 'no'}>{t.allowed ? '200' : String(t.status)}</span>
          </button>
        ))}
      </div>

      {trace && (
        <div style={{ marginTop: 12 }}>
          <h4>Decision #{trace.id}</h4>
          <div className="grid2" style={{ marginBottom: 10 }}>
            <div className="stat">
              <span>Result</span>
              <b style={{ color: trace.allowed ? '#38d39f' : '#ff7a7a' }}>{trace.allowed ? 'allowed' : 'denied'}</b>
              <small>{'decidedBy: ' + trace.decidedBy}</small>
            </div>
            <div className="stat">
              <span>Latency added</span>
              <b>{ms(trace.latencyMs)}</b>
              <small>{trace.strict ? 'strict: one Redis round trip' : 'lease: no network'}</small>
            </div>
          </div>

          <h4>Hops</h4>
          {trace.hops.map((hop, i) => (
            <div key={i} className={'hop ' + (hop.decision === 'deny' ? 'deny' : 'allow')}>
              <b>
                {i + 1}. {hop.tier} · {hop.decision}
              </b>
              <span>
                {hop.note} · cumulative {ms(hop.latencyMs)}
              </span>
            </div>
          ))}

          <h4>Headers on the wire</h4>
          <pre className="headers">
            <span className={trace.allowed ? 'status' : 'bad'}>
              {'HTTP/1.1 ' + trace.status + ' ' + (trace.allowed ? 'OK' : trace.status === 403 ? 'Forbidden' : trace.status === 503 ? 'Service Unavailable' : 'Too Many Requests')}
            </span>
            {'\n'}
            {trace.headers.join('\n')}
          </pre>
        </div>
      )}
    </div>
  );
}

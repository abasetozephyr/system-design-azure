import type { Config } from '../engine/types';
import { CHALLENGES, type Summary } from '../engine/challenges';
import { n } from '../engine/format';

interface Props {
  cfg: Config;
  summary: Summary;
  overAdmissionMs: number;
}

export default function Challenges({ cfg, summary, overAdmissionMs }: Props) {
  const input = { cfg, summary, overAdmissionMs };
  const passed = CHALLENGES.filter((c) => c.pass(input)).length;

  return (
    <div className="card">
      <h3>Challenges</h3>
      <p className="muted">
        Six configurations that teach the six claims of the design. Each one is checked against the live fleet,
        not against your intent: change a slider until it passes.
      </p>
      <div className="stat" style={{ marginBottom: 12 }}>
        <span>Progress</span>
        <b>
          {passed} / {CHALLENGES.length}
        </b>
        <small>{n(summary.decisionsPerSec)} decisions/s · {n(summary.redisOpsPerSec)} Redis ops/s</small>
      </div>

      {CHALLENGES.map((challenge) => {
        const ok = challenge.pass(input);
        return (
          <div key={challenge.id} className={'challenge' + (ok ? ' pass' : '')}>
            <div className="title">
              <span>{challenge.title}</span>
              <em style={{ color: ok ? '#38d39f' : '#8fa2cc' }}>{ok ? 'passed' : 'open'}</em>
            </div>
            <p>{challenge.task}</p>
            <p className="why">{challenge.why}</p>
            <div className="watch">{challenge.watch(input)}</div>
          </div>
        );
      })}

      <p className="note">
        The bounds in these challenges are the ones in <code>system-design.md</code> §10.2 and §13.3. A configuration
        that passes here is a configuration the design would accept; it is a model, not a benchmark.
      </p>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { DEFAULT_TIER, formatCompact, tierById, type TierId } from './data/tiers';
import { ArchitecturePage } from './pages/ArchitecturePage';
import { CrdtPage } from './pages/CrdtPage';
import { OverviewPage } from './pages/OverviewPage';
import { ShardingPage } from './pages/ShardingPage';

const NAV = [
  { href: '#/', match: '/', num: '00', label: 'Overview' },
  {
    href: '#/architecture',
    match: '/architecture',
    num: '01',
    label: 'Architecture map',
  },
  { href: '#/crdt', match: '/crdt', num: '02', label: 'CRDT merge lab' },
  { href: '#/sharding', match: '/sharding', num: '03', label: 'Sharding lab' },
];

const ROADMAP = [
  'Failure injection lab',
  'Windows & reconciliation',
  'Azure zone / region map',
  'Capacity & cost calculator',
  'Full docs + Bicep',
];

function normalize(hash: string): string {
  const route = hash.replace(/^#/, '') || '/';
  return route.length > 1 && route.endsWith('/') ? route.slice(0, -1) : route;
}

function useRoute(): string {
  const [route, setRoute] = useState(() => normalize(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(normalize(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

export function App() {
  const route = useRoute();
  const [tierId, setTierId] = useState<TierId>(DEFAULT_TIER);
  const tier = tierById(tierId);

  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [route]);

  useEffect(() => {
    const page = NAV.find((item) => item.match === route);
    document.title = page
      ? `${page.label} · Distributed Counter Lab`
      : 'Distributed Counter Lab';
  }, [route]);

  const pickTier = (id: TierId) => {
    setTierId(id);
    window.location.hash = '/architecture';
  };

  return (
    <div className="app">
      <aside className="sidebar">
        <a className="brand" href="#/">
          <span className="brand-mark">&Sigma;</span>
          <span className="brand-copy">
            <strong>Counter Lab</strong>
            <small>Azure system design</small>
          </span>
        </a>

        <nav className="nav" aria-label="Chapters">
          {NAV.map((item) => (
            <a
              key={item.href}
              href={item.href}
              className={route === item.match ? 'is-active' : ''}
            >
              <span className="nav-num">{item.num}</span>
              <span>{item.label}</span>
            </a>
          ))}
        </nav>

        <div className="roadmap">
          <div className="sidebar-label">Next in the build</div>
          <ul>
            {ROADMAP.map((item) => (
              <li key={item}>
                <span>{item}</span>
                <em>next</em>
              </li>
            ))}
          </ul>
        </div>

        <div className="sidebar-foot">
          <span>Slice 01 · 3 of 8 diagrams</span>
          <span>Baseline 100k users · step-up 50k RPS</span>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="topbar-left">
            <span className="topbar-title">Distributed Counter Lab</span>
            <nav className="mobile-nav" aria-label="Chapters">
              {NAV.map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  className={route === item.match ? 'is-active' : ''}
                >
                  {item.label}
                </a>
              ))}
            </nav>
          </div>
          <div className="tier-pill">
            <span className="tier-pill-dot" />
            {tier.label} · {formatCompact(tier.users)} users
          </div>
        </header>

        <main className="page">
          {route === '/architecture' && (
            <ArchitecturePage tier={tier} onTier={setTierId} />
          )}
          {route === '/crdt' && <CrdtPage />}
          {route === '/sharding' && <ShardingPage />}
          {route !== '/architecture' &&
            route !== '/crdt' &&
            route !== '/sharding' && (
              <OverviewPage onPickTier={pickTier} />
            )}
        </main>
      </div>
    </div>
  );
}

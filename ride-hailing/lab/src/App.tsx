import { useEffect, useState } from 'react';
import { ArchitecturePage } from './pages/ArchitecturePage';
import { AzurePage } from './pages/AzurePage';
import { DispatchPage } from './pages/DispatchPage';
import { GeoPage } from './pages/GeoPage';
import { OverviewPage } from './pages/OverviewPage';
import { RidePage } from './pages/RidePage';
import { ScalePage } from './pages/ScalePage';

const NAV = [
  { href: '#/', match: '/', num: '00', label: 'Overview' },
  { href: '#/ride', match: '/ride', num: '01', label: 'Ride lab' },
  { href: '#/dispatch', match: '/dispatch', num: '02', label: 'Dispatch' },
  { href: '#/geo', match: '/geo', num: '03', label: 'Geo index' },
  { href: '#/architecture', match: '/architecture', num: '04', label: 'Architecture' },
  { href: '#/scale', match: '/scale', num: '05', label: 'Scale' },
  { href: '#/azure', match: '/azure', num: '06', label: 'On Azure' },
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

  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [route]);

  useEffect(() => {
    const page = NAV.find((item) => item.match === route);
    document.title = page
      ? `${page.label} · Ride-hailing lab`
      : 'Ride-hailing lab — a city, dispatched';
  }, [route]);

  const page =
    route === '/ride' ? (
      <RidePage />
    ) : route === '/dispatch' ? (
      <DispatchPage />
    ) : route === '/geo' ? (
      <GeoPage />
    ) : route === '/architecture' ? (
      <ArchitecturePage />
    ) : route === '/scale' ? (
      <ScalePage />
    ) : route === '/azure' ? (
      <AzurePage />
    ) : (
      <OverviewPage />
    );

  return (
    <div className="app">
      <aside className="sidebar">
        <a className="brand" href="#/">
          <span className="brand-mark">◎</span>
          <span className="brand-copy">
            <strong>Ride Lab</strong>
            <small>A city, dispatched</small>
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

        <div className="sidebar-foot">
          <span>Slice 08 · 6 labs, 2 documents</span>
          <span>25M trips/day · 3,000 req/s</span>
          <span>2.5M location writes/s · ~1 GB live</span>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="topbar-left">
            <span className="topbar-title">Ride-hailing · system design</span>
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
            8M drivers online · 400k cells
          </div>
        </header>

        <main className="page">{page}</main>
      </div>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { ArchitecturePage } from './pages/ArchitecturePage';
import { AzurePage } from './pages/AzurePage';
import { FanoutPage } from './pages/FanoutPage';
import { InternalsPage } from './pages/InternalsPage';
import { OverviewPage } from './pages/OverviewPage';
import { QueuePage } from './pages/QueuePage';
import { ScalePage } from './pages/ScalePage';
import { SendLabPage } from './pages/SendLabPage';

const NAV = [
  { href: '#/', match: '/', num: '00', label: 'Overview' },
  { href: '#/send', match: '/send', num: '01', label: 'Send lab' },
  { href: '#/fanout', match: '/fanout', num: '02', label: 'Fan-out' },
  { href: '#/queues', match: '/queues', num: '03', label: 'Queues & retries' },
  { href: '#/internals', match: '/internals', num: '04', label: 'Internals' },
  { href: '#/architecture', match: '/architecture', num: '05', label: 'Architecture' },
  { href: '#/scale', match: '/scale', num: '06', label: 'Scale' },
  { href: '#/azure', match: '/azure', num: '07', label: 'On Azure' },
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
      ? `${page.label} · Notification lab`
      : 'Notification lab — one event, thirty million phones';
  }, [route]);

  const page =
    route === '/send' ? (
      <SendLabPage />
    ) : route === '/fanout' ? (
      <FanoutPage />
    ) : route === '/queues' ? (
      <QueuePage />
    ) : route === '/internals' ? (
      <InternalsPage />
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
          <span className="brand-mark">🔔</span>
          <span className="brand-copy">
            <strong>Notification Lab</strong>
            <small>One event, 30M phones</small>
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
          <span>Slice 09 · 7 chapters, 3 documents</span>
          <span>150M users · 4B events/day</span>
          <span>220k/s peak · 8M connections</span>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="topbar-left">
            <span className="topbar-title">Notification system · system design</span>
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
            4B events/day · 30M broadcast/hour
          </div>
        </header>

        <main className="page">{page}</main>
      </div>
    </div>
  );
}

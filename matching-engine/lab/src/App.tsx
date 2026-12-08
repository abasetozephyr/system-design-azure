import { useEffect, useState } from 'react';
import { ArchitecturePage } from './pages/ArchitecturePage';
import { AzurePage } from './pages/AzurePage';
import { BookPage } from './pages/BookPage';
import { ConcurrencyPage } from './pages/ConcurrencyPage';
import { InternalsPage } from './pages/InternalsPage';
import { OverviewPage } from './pages/OverviewPage';
import { ScalePage } from './pages/ScalePage';

const NAV = [
  { href: '#/', match: '/', num: '00', label: 'Overview' },
  { href: '#/book', match: '/book', num: '01', label: 'Matching lab' },
  { href: '#/internals', match: '/internals', num: '02', label: 'Internals' },
  { href: '#/concurrency', match: '/concurrency', num: '03', label: 'Concurrency' },
  { href: '#/architecture', match: '/architecture', num: '04', label: 'Architecture' },
  { href: '#/scale', match: '/scale', num: '05', label: 'Scale & geo' },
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
      ? `${page.label} · Matching engine lab`
      : 'Matching engine lab — high-frequency trading';
  }, [route]);

  const page =
    route === '/book' ? (
      <BookPage />
    ) : route === '/internals' ? (
      <InternalsPage />
    ) : route === '/concurrency' ? (
      <ConcurrencyPage />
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
          <span className="brand-mark">≡</span>
          <span className="brand-copy">
            <strong>Matching Lab</strong>
            <small>High-frequency trading</small>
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
          <span>Slice 07 · 6 labs, 2 documents</span>
          <span>500M DAU · 32 shards · 8,000 symbols</span>
          <span>p99 match 12 µs · RPO 0 in region</span>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="topbar-left">
            <span className="topbar-title">Matching engine · system design</span>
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
            1.5B orders/day · 222k commands/s
          </div>
        </header>

        <main className="page">{page}</main>
      </div>
    </div>
  );
}

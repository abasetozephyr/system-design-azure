import { useEffect, useState } from 'react';
import { ArchitecturePage } from './pages/ArchitecturePage';
import { AzurePage } from './pages/AzurePage';
import { DashboardPage } from './pages/DashboardPage';
import { DispatchPage } from './pages/DispatchPage';
import { GeoPage } from './pages/GeoPage';
import { OrderPage } from './pages/OrderPage';
import { OverviewPage } from './pages/OverviewPage';
import { ScalePage } from './pages/ScalePage';

const NAV = [
  { href: '#/', match: '/', num: '00', label: 'Overview' },
  { href: '#/dashboard', match: '/dashboard', num: '01', label: 'Live dashboard' },
  { href: '#/order', match: '/order', num: '02', label: 'Order lab' },
  { href: '#/dispatch', match: '/dispatch', num: '03', label: 'Dispatch' },
  { href: '#/geo', match: '/geo', num: '04', label: 'Geo & ETA' },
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

  useEffect(() => { window.scrollTo({ top: 0 }); }, [route]);

  useEffect(() => {
    const page = NAV.find((item) => item.match === route);
    document.title = page
      ? `${page.label} · Food delivery lab`
      : 'Food delivery lab — from tap to door';
  }, [route]);

  const page =
    route === '/dashboard' ? <DashboardPage />
    : route === '/order' ? <OrderPage />
    : route === '/dispatch' ? <DispatchPage />
    : route === '/geo' ? <GeoPage />
    : route === '/architecture' ? <ArchitecturePage />
    : route === '/scale' ? <ScalePage />
    : route === '/azure' ? <AzurePage />
    : <OverviewPage />;

  return (
    <div className="app">
      <aside className="sidebar">
        <a className="brand" href="#/">
          <span className="brand-mark">🍔</span>
          <span className="brand-copy">
            <strong>Food Delivery Lab</strong>
            <small>From tap to door</small>
          </span>
        </a>
        <nav className="nav" aria-label="Chapters">
          {NAV.map((item) => (
            <a key={item.href} href={item.href} className={route === item.match ? 'is-active' : ''}>
              <span className="nav-num">{item.num}</span>
              <span>{item.label}</span>
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">
          <span>500M registered · 40M orders/peak day</span>
          <span>4,500 placements/s · 350k couriers</span>
          <span>88k location writes/s</span>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="topbar-left">
            <span className="topbar-title">Food delivery · system design</span>
            <nav className="mobile-nav" aria-label="Chapters">
              {NAV.map((item) => (
                <a key={item.href} href={item.href} className={route === item.match ? 'is-active' : ''}>{item.label}</a>
              ))}
            </nav>
          </div>
          <div className="tier-pill">
            <span className="tier-pill-dot" />
            Live dashboard simulated · Azure design in docs
          </div>
        </header>
        <main className="page">{page}</main>
      </div>
    </div>
  );
}

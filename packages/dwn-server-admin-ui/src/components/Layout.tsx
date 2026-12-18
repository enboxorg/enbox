import { LocationProvider, Route, Router, useLocation } from 'preact-iso';
import { clearToken } from '../lib/api';
import { Overview } from '../views/Overview';
import { Tenants } from '../views/Tenants';
import { Connections } from '../views/Connections';
import { Events } from '../views/Events';
import { Configuration } from '../views/Configuration';
import { Passkeys } from '../views/Passkeys';
import { AuditLog } from '../views/AuditLog';

type LayoutProps = {
  onLogout: () => void;
};

type NavItem = {
  path  : string;
  label : string;
};

const navItems: NavItem[] = [
  { path: '/admin/',            label: 'Overview' },
  { path: '/admin/tenants',     label: 'Tenants' },
  { path: '/admin/connections', label: 'Connections' },
  { path: '/admin/events',      label: 'Events' },
  { path: '/admin/config',      label: 'Configuration' },
  { path: '/admin/passkeys',   label: 'Passkeys' },
  { path: '/admin/audit',       label: 'Audit Log' },
];

function LayoutContent({ onLogout }: LayoutProps) {
  const { path: currentUrl } = useLocation();

  const handleLogout = () => {
    clearToken();
    window.dispatchEvent(new CustomEvent('auth-change'));
    onLogout();
  };

  const isActive = (path: string): boolean => {
    if (path === '/admin/') {
      return currentUrl === '/admin/' || currentUrl === '/admin';
    }
    return currentUrl.startsWith(path);
  };

  return (
    <div class="app-layout">
      <aside class="sidebar">
        <div class="sidebar-header">
          <h1>DWN Admin</h1>
          <div class="subtitle">Server Dashboard</div>
        </div>
        <nav class="sidebar-nav">
          {navItems.map((item) => (
            <a
              key={item.path}
              href={item.path}
              class={isActive(item.path) ? 'active' : ''}
            >
              <span>{item.label}</span>
            </a>
          ))}
        </nav>
        <div class="sidebar-footer">
          <button type="button" onClick={handleLogout}>Sign Out</button>
        </div>
      </aside>
      <main class="main-content">
        <Router>
          <Route path="/admin" component={Overview} />
          <Route path="/admin/" component={Overview} />
          <Route path="/admin/tenants" component={Tenants} />
          <Route path="/admin/tenants/:did" component={Tenants} />
          <Route path="/admin/connections" component={Connections} />
          <Route path="/admin/events" component={Events} />
          <Route path="/admin/config" component={Configuration} />
          <Route path="/admin/passkeys" component={Passkeys} />
          <Route path="/admin/audit" component={AuditLog} />
        </Router>
      </main>
    </div>
  );
}

export function Layout({ onLogout }: LayoutProps) {
  return (
    <LocationProvider>
      <LayoutContent onLogout={onLogout} />
    </LocationProvider>
  );
}

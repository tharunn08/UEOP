import { StrictMode, useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiError, get, post, setCsrf, setUnauthorizedHandler, type Me } from './api.ts';
import {
  AppContext,
  Button,
  ErrorNote,
  Loading,
  type AppState,
  type Business,
  type Warehouse,
} from './ui.tsx';
import { CommandCentre } from './pages/CommandCentre.tsx';
import { InventoryPage } from './pages/Inventory.tsx';
import { OrdersPage } from './pages/Orders.tsx';
import { TransfersPage } from './pages/Transfers.tsx';
import { ApprovalsPage } from './pages/Approvals.tsx';
import { CatalogPage } from './pages/Catalog.tsx';
import { IntegrationsPage } from './pages/Integrations.tsx';
import { AdminPage } from './pages/Admin.tsx';
import { AuditPage } from './pages/Audit.tsx';
import './styles.css';

interface NavItem {
  path: string;
  label: string;
  permission: string;
  render: () => ReactNode;
}

const NAV: Array<{ group: string; items: NavItem[] }> = [
  {
    group: 'Operate',
    items: [
      {
        path: 'command',
        label: 'Command Centre',
        permission: 'analytics.read',
        render: () => <CommandCentre />,
      },
      { path: 'orders', label: 'Orders', permission: 'orders.read', render: () => <OrdersPage /> },
      {
        path: 'inventory',
        label: 'Inventory',
        permission: 'inventory.read',
        render: () => <InventoryPage />,
      },
      {
        path: 'transfers',
        label: 'Transfers',
        permission: 'transfers.read',
        render: () => <TransfersPage />,
      },
      {
        path: 'approvals',
        label: 'Approvals',
        permission: 'inventory.read',
        render: () => <ApprovalsPage />,
      },
    ],
  },
  {
    group: 'Connect',
    items: [
      {
        path: 'integrations',
        label: 'Integrations',
        permission: 'integrations.read',
        render: () => <IntegrationsPage />,
      },
      { path: 'catalog', label: 'Catalogue', permission: 'catalog.read', render: () => <CatalogPage /> },
    ],
  },
  {
    group: 'Govern',
    items: [
      { path: 'admin', label: 'Administration', permission: 'org.read', render: () => <AdminPage /> },
      { path: 'audit', label: 'Audit trail', permission: 'audit.read', render: () => <AuditPage /> },
    ],
  },
];

function currentPath(): string {
  return window.location.hash.replace(/^#\/?/, '').split('?')[0] || 'command';
}

function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await post<{ csrfToken: string }>('/api/v1/auth/login', { email, password });
      setCsrf(result.csrfToken);
      onSignedIn();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };
  return (
    <main className="login">
      <div className="login-brand">
        <p className="brand-mark">UEOP</p>
        <h1>One control plane for every business and every warehouse.</h1>
        <p>
          Stock, orders, transfers and website integrations for Sake of Health, Nature Blends and Ixitek, in
          one place.
        </p>
      </div>
      <form className="login-form" onSubmit={submit}>
        <h2>Sign in</h2>
        <label className="field">
          <span>Work email</span>
          <input
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label className="field">
          <span>Password</span>
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <ErrorNote error={error} />
        <Button kind="primary" type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </Button>
        <p className="login-foot">Accounts are created by your administrator.</p>
      </form>
    </main>
  );
}

function Shell() {
  const [me, setMe] = useState<Me | null>(null);
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [status, setStatus] = useState<'loading' | 'signed-out' | 'ready' | 'setup'>('loading');
  const [setupMessage, setSetupMessage] = useState('');
  const [path, setPath] = useState(currentPath());
  const [scope, setScope] = useState(() => localStorageGet('ueop.scope'));
  const [toasts, setToasts] = useState<Array<{ id: number; message: string; tone: string }>>([]);
  const [menuOpen, setMenuOpen] = useState(false);

  const loadReference = useCallback(async () => {
    const [b, w] = await Promise.all([get('/api/v1/businesses'), get('/api/v1/warehouses')]);
    setBusinesses(b.items);
    setWarehouses(w.items);
  }, []);

  const load = useCallback(async () => {
    try {
      const result = await get<Me & { authenticated: boolean }>('/api/v1/auth/session');
      if (!result.authenticated) {
        setStatus('signed-out');
        return;
      }
      setCsrf(result.csrfToken);
      setMe(result);
      await loadReference();
      setStatus('ready');
    } catch (error) {
      if (error instanceof ApiError && error.code === 'setup_required') {
        setSetupMessage(error.message);
        setStatus('setup');
      } else setStatus('signed-out');
    }
  }, [loadReference]);

  useEffect(() => {
    setUnauthorizedHandler(() => setStatus('signed-out'));
    void load();
    const onHash = () => {
      setPath(currentPath());
      setMenuOpen(false);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [load]);

  const state: AppState | null = useMemo(
    () =>
      me
        ? {
            me,
            businesses,
            warehouses,
            scope,
            setScope: (id: string) => {
              setScope(id);
              localStorageSet('ueop.scope', id);
            },
            can: (permission: string) => me.permissions.includes(permission),
            reloadReference: loadReference,
            toast: (message: string, tone: 'ok' | 'risk' = 'ok') => {
              const id = Date.now() + Math.random();
              setToasts((list) => [...list, { id, message, tone }]);
              setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), 4500);
            },
            navigate: (to: string) => {
              window.location.hash = `#/${to}`;
            },
            logout: () => {
              void post('/api/v1/auth/logout').finally(() => {
                setMe(null);
                setStatus('signed-out');
              });
            },
          }
        : null,
    [me, businesses, warehouses, scope, loadReference],
  );

  if (status === 'loading') return <Loading />;
  if (status === 'setup') {
    return (
      <main className="login">
        <div className="login-brand">
          <p className="brand-mark">UEOP</p>
          <h1>Setup required</h1>
          <p>{setupMessage}</p>
          <p>Set the missing environment variables in hPanel, then restart the app.</p>
        </div>
      </main>
    );
  }
  if (status === 'signed-out' || !state) return <Login onSignedIn={() => void load()} />;

  const visibleNav = NAV.map((group) => ({
    ...group,
    items: group.items.filter((item) => state.can(item.permission)),
  })).filter((g) => g.items.length);
  const active =
    visibleNav.flatMap((g) => g.items).find((item) => item.path === path.split('/')[0]) ??
    visibleNav[0]?.items[0];
  const scopeValid = !scope || businesses.some((b) => b.id === scope);
  const role = me!.user.isSuperAdmin ? 'Super administrator' : (me!.assignments[0]?.roleLabel ?? 'No role');

  return (
    <AppContext.Provider value={{ ...state, scope: scopeValid ? scope : '' }}>
      <div className={`shell${menuOpen ? ' menu-open' : ''}`}>
        <nav className="rail" aria-label="Workspaces">
          <a className="rail-brand" href="#/command">
            <span className="brand-mark">UEOP</span>
            <span className="rail-tag">Unified Enterprise Operations Platform</span>
          </a>
          {visibleNav.map((group) => (
            <div key={group.group} className="rail-group">
              <p className="rail-heading">{group.group}</p>
              {group.items.map((item) => (
                <a
                  key={item.path}
                  href={`#/${item.path}`}
                  className={item === active ? 'active' : undefined}
                  aria-current={item === active ? 'page' : undefined}
                >
                  {item.label}
                </a>
              ))}
            </div>
          ))}
          <div className="rail-user">
            <p className="rail-user-name">{me!.user.displayName}</p>
            <p className="rail-user-role">{role}</p>
            <button type="button" className="rail-signout" onClick={state.logout}>
              Sign out
            </button>
          </div>
        </nav>
        <div className="main">
          <div className="topbar">
            <button
              type="button"
              className="menu-toggle"
              onClick={() => setMenuOpen(!menuOpen)}
              aria-expanded={menuOpen}
            >
              Menu
            </button>
            <label className="scope">
              <span>Showing</span>
              <select value={scopeValid ? scope : ''} onChange={(e) => state.setScope(e.target.value)}>
                <option value="">All businesses I can access</option>
                {businesses.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="content">
            {active ? active.render() : <p>You have no workspaces yet. Ask an administrator for a role.</p>}
          </div>
        </div>
        <div className="toasts" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`toast toast-${t.tone}`}>
              {t.message}
            </div>
          ))}
        </div>
      </div>
    </AppContext.Provider>
  );
}

function localStorageGet(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function localStorageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable (private mode); the scope then resets on reload.
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Shell />
  </StrictMode>,
);

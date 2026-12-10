import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ApiError, type Me } from './api.ts';
import { humanize, toneOf } from './format.ts';

// ---- App context --------------------------------------------------------------------------------------

export interface Business {
  id: string;
  code: string;
  name: string;
  organization_id: string;
  organization_name?: string;
  status: string;
  inventory_policy: string;
  adjustment_approval_threshold: number;
  warehouses: Array<{ id: string; code: string; name: string; is_default: number }>;
}

export interface Warehouse {
  id: string;
  code: string;
  name: string;
  city: string | null;
  organization_id: string;
  capacity_units: number | null;
  businesses: Array<{ id: string; code: string; name: string }>;
}

export interface AppState {
  me: Me;
  businesses: Business[];
  warehouses: Warehouse[];
  scope: string;
  setScope(id: string): void;
  can(permission: string): boolean;
  reloadReference(): Promise<void>;
  toast(message: string, tone?: 'ok' | 'risk'): void;
  navigate(path: string): void;
  logout(): void;
}

export const AppContext = createContext<AppState | null>(null);

export function useApp(): AppState {
  const value = useContext(AppContext);
  if (!value) throw new Error('AppContext missing');
  return value;
}

// ---- Data loading ---------------------------------------------------------------------------------------

export function useLoad<T>(
  loader: () => Promise<T>,
  deps: unknown[],
): { data: T | null; error: Error | null; loading: boolean; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setLoading(true);
    loader()
      .then((result) => {
        if (!live) return;
        setData(result);
        setError(null);
      })
      .catch((err: Error) => live && setError(err))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload };
}

// ---- Small building blocks ----------------------------------------------------------------------------

export function Badge({ value, label }: { value: unknown; label?: string }) {
  return <span className={`badge badge-${toneOf(value)}`}>{label ?? humanize(value)}</span>;
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}

export function Section({
  title,
  description,
  actions,
  children,
  flush,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
  flush?: boolean;
}) {
  return (
    <section className={`section${flush ? ' section-flush' : ''}`}>
      <div className="section-head">
        <div>
          <h2>{title}</h2>
          {description ? <p>{description}</p> : null}
        </div>
        {actions ? <div className="section-actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  const message = error instanceof Error ? error.message : String(error);
  const details =
    error instanceof ApiError && error.details && typeof error.details === 'object'
      ? (error.details as { errors?: Array<{ row: number; error: string }> })
      : null;
  return (
    <div className="note note-risk" role="alert">
      <strong>{message}</strong>
      {details?.errors ? (
        <ul>
          {details.errors.slice(0, 20).map((e) => (
            <li key={e.row}>
              Row {e.row}: {e.error}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function Empty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {hint ? <p>{hint}</p> : null}
      {action}
    </div>
  );
}

export function Loading() {
  return (
    <div className="loading" aria-live="polite">
      Loading…
    </div>
  );
}

export function Button({
  children,
  onClick,
  kind = 'secondary',
  type = 'button',
  disabled,
  title,
}: {
  children: ReactNode;
  onClick?: () => void;
  kind?: 'primary' | 'secondary' | 'danger' | 'quiet';
  type?: 'button' | 'submit';
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button type={type} className={`btn btn-${kind}`} onClick={onClick} disabled={disabled} title={title}>
      {children}
    </button>
  );
}

export function Select({
  value,
  onChange,
  options,
  label,
  includeAll,
}: {
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string }>;
  label: string;
  includeAll?: string;
}) {
  return (
    <label className="filter">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {includeAll !== undefined ? <option value="">{includeAll}</option> : null}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Search({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <label className="filter filter-search">
      <span>Search</span>
      <input
        type="search"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

export function KeyValues({ items }: { items: Array<[string, ReactNode]> }) {
  return (
    <dl className="kv">
      {items.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v ?? '–'}</dd>
        </div>
      ))}
    </dl>
  );
}

// ---- Table ----------------------------------------------------------------------------------------------

export interface Column<T> {
  key: string;
  label: string;
  render?: (row: T) => ReactNode;
  align?: 'right';
  sort?: (row: T) => string | number;
  width?: string;
}

export function Table<T extends Record<string, any>>({
  columns,
  rows,
  onRowClick,
  empty,
  pageSize = 25,
  rowKey = 'id',
}: {
  columns: Column<T>[];
  rows: T[];
  onRowClick?: (row: T) => void;
  empty?: ReactNode;
  pageSize?: number;
  rowKey?: string;
}) {
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [desc, setDesc] = useState(false);
  const [page, setPage] = useState(0);
  useEffect(() => setPage(0), [rows]);
  const sorted = useMemo(() => {
    if (!sortKey) return rows;
    const column = columns.find((c) => c.key === sortKey);
    const value = (row: T) => (column?.sort ? column.sort(row) : row[sortKey]);
    return [...rows].sort((a, b) => {
      const x = value(a);
      const y = value(b);
      const cmp =
        typeof x === 'number' && typeof y === 'number'
          ? x - y
          : String(x ?? '').localeCompare(String(y ?? ''));
      return desc ? -cmp : cmp;
    });
  }, [rows, sortKey, desc, columns]);
  if (!rows.length) return <>{empty ?? <Empty title="Nothing here yet" />}</>;
  const pages = Math.ceil(sorted.length / pageSize);
  const visible = sorted.slice(page * pageSize, page * pageSize + pageSize);
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            {columns.map((c) => (
              <th
                key={c.key}
                className={c.align === 'right' ? 'num' : undefined}
                style={c.width ? { width: c.width } : undefined}
                aria-sort={sortKey === c.key ? (desc ? 'descending' : 'ascending') : 'none'}
              >
                <button
                  type="button"
                  className="th-sort"
                  onClick={() => {
                    if (sortKey === c.key) setDesc(!desc);
                    else {
                      setSortKey(c.key);
                      setDesc(false);
                    }
                  }}
                >
                  {c.label}
                  {sortKey === c.key ? <span aria-hidden="true">{desc ? ' ↓' : ' ↑'}</span> : null}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visible.map((row, index) => (
            <tr
              key={String(row[rowKey] ?? index)}
              className={onRowClick ? 'clickable' : undefined}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
              onKeyDown={onRowClick ? (e) => (e.key === 'Enter' ? onRowClick(row) : undefined) : undefined}
              tabIndex={onRowClick ? 0 : undefined}
            >
              {columns.map((c) => (
                <td key={c.key} className={c.align === 'right' ? 'num' : undefined}>
                  {c.render ? c.render(row) : (row[c.key] ?? '–')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {pages > 1 ? (
        <div className="pager">
          <span>
            {page * pageSize + 1}–{Math.min(sorted.length, (page + 1) * pageSize)} of {sorted.length}
          </span>
          <Button kind="quiet" disabled={page === 0} onClick={() => setPage(page - 1)}>
            Previous
          </Button>
          <Button kind="quiet" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>
            Next
          </Button>
        </div>
      ) : null}
    </div>
  );
}

// ---- Overlays -------------------------------------------------------------------------------------------

function useEscape(onClose: () => void) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose]);
}

export function Drawer({
  title,
  subtitle,
  onClose,
  children,
  actions,
}: {
  title: string;
  subtitle?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  actions?: ReactNode;
}) {
  useEscape(onClose);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="drawer" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        <div className="drawer-head">
          <div>
            <h2>{title}</h2>
            {subtitle ? <div className="drawer-sub">{subtitle}</div> : null}
          </div>
          <Button kind="quiet" onClick={onClose}>
            Close
          </Button>
        </div>
        {actions ? <div className="drawer-actions">{actions}</div> : null}
        <div className="drawer-body">{children}</div>
      </aside>
    </div>
  );
}

export interface Field {
  name: string;
  label: string;
  type?: 'text' | 'number' | 'select' | 'textarea' | 'checkbox' | 'password' | 'email' | 'date';
  step?: string;
  options?: Array<{ value: string; label: string }>;
  required?: boolean;
  help?: string;
  min?: number;
  placeholder?: string;
}

export function FormDialog({
  title,
  description,
  fields,
  initial = {},
  submitLabel,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  description?: string;
  fields: Field[];
  initial?: Record<string, unknown>;
  submitLabel: string;
  onSubmit: (values: Record<string, any>) => Promise<void>;
  onClose: () => void;
  children?: ReactNode;
}) {
  useEscape(onClose);
  const [values, setValues] = useState<Record<string, any>>(() => {
    const start: Record<string, any> = { ...initial };
    for (const f of fields)
      if (start[f.name] === undefined && f.type === 'select' && f.options?.length && f.required)
        start[f.name] = f.options[0]!.value;
    return start;
  });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLFormElement>(null);
  useEffect(() => {
    first.current?.querySelector<HTMLElement>('input, select, textarea')?.focus();
  }, []);
  const set = (name: string, value: unknown) => setValues((v) => ({ ...v, [name]: value }));
  return (
    <div className="overlay overlay-center" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        ref={first}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            const out: Record<string, any> = {};
            for (const f of fields) {
              const raw = values[f.name];
              if (f.type === 'number')
                out[f.name] = raw === '' || raw === undefined ? undefined : Number(raw);
              else if (f.type === 'checkbox') out[f.name] = Boolean(raw);
              else out[f.name] = raw === '' ? undefined : raw;
            }
            await onSubmit({ ...values, ...out });
          } catch (err) {
            setError(err);
            setBusy(false);
          }
        }}
      >
        <h2>{title}</h2>
        {description ? <p className="dialog-desc">{description}</p> : null}
        <div className="fields">
          {fields.map((f) => (
            <label key={f.name} className={`field${f.type === 'checkbox' ? ' field-check' : ''}`}>
              <span>
                {f.label}
                {f.required ? '' : <em> (optional)</em>}
              </span>
              {f.type === 'select' ? (
                <select
                  value={values[f.name] ?? ''}
                  required={f.required}
                  onChange={(e) => set(f.name, e.target.value)}
                >
                  {f.required ? null : <option value="">None</option>}
                  {f.options?.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : f.type === 'textarea' ? (
                <textarea
                  value={values[f.name] ?? ''}
                  required={f.required}
                  placeholder={f.placeholder}
                  rows={6}
                  onChange={(e) => set(f.name, e.target.value)}
                />
              ) : f.type === 'checkbox' ? (
                <input
                  type="checkbox"
                  checked={Boolean(values[f.name])}
                  onChange={(e) => set(f.name, e.target.checked)}
                />
              ) : (
                <input
                  type={f.type ?? 'text'}
                  value={values[f.name] ?? ''}
                  required={f.required}
                  min={f.min}
                  step={f.step}
                  placeholder={f.placeholder}
                  autoComplete={f.type === 'password' ? 'new-password' : 'off'}
                  onChange={(e) => set(f.name, e.target.value)}
                />
              )}
              {f.help ? <small>{f.help}</small> : null}
            </label>
          ))}
        </div>
        {children}
        <ErrorNote error={error} />
        <div className="dialog-actions">
          <Button kind="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="primary" type="submit" disabled={busy}>
            {busy ? 'Working…' : submitLabel}
          </Button>
        </div>
      </form>
    </div>
  );
}

export function Confirm({
  title,
  message,
  confirmLabel,
  danger,
  onConfirm,
  onClose,
  reason,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  reason?: string;
  onConfirm: (reason: string) => Promise<void>;
  onClose: () => void;
}) {
  return (
    <FormDialog
      title={title}
      description={message}
      fields={reason ? [{ name: 'reason', label: reason, required: true }] : []}
      submitLabel={confirmLabel}
      onSubmit={(values) => onConfirm(values.reason ?? '')}
      onClose={onClose}
    >
      {danger ? <p className="note note-warn">This cannot be undone.</p> : null}
    </FormDialog>
  );
}

export function SecretReveal({ secret, onClose }: { secret: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="overlay overlay-center">
      <div className="dialog" role="dialog" aria-modal="true" aria-label="Webhook secret">
        <h2>Copy the webhook secret now</h2>
        <p className="dialog-desc">
          The website signs every event with this secret. UEOP stores it encrypted and will not show it again.
        </p>
        <code className="secret">{secret}</code>
        <div className="dialog-actions">
          <Button
            onClick={() => {
              void navigator.clipboard?.writeText(secret).then(() => setCopied(true));
            }}
          >
            {copied ? 'Copied' : 'Copy secret'}
          </Button>
          <Button kind="primary" onClick={onClose}>
            I have stored it
          </Button>
        </div>
      </div>
    </div>
  );
}

export function optionsFrom<T extends { id: string; name: string; code?: string }>(
  items: T[],
): Array<{ value: string; label: string }> {
  return items.map((i) => ({ value: i.id, label: i.code ? `${i.name} (${i.code})` : i.name }));
}

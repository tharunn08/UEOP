const number = new Intl.NumberFormat('en-IN');
const rupees = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});
const dateTime = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

export const n = (value: unknown): string =>
  value === null || value === undefined || value === '' ? '–' : number.format(Number(value));
export const money = (minor: unknown): string =>
  minor === null || minor === undefined ? '–' : rupees.format(Number(minor) / 100);
const rupeesExact = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});
/** Prices keep their paise (₹62.50); totals elsewhere round to whole rupees. */
export const price = (minor: unknown): string =>
  minor === null || minor === undefined ? '–' : rupeesExact.format(Number(minor) / 100);
export const day = (iso: unknown): string =>
  iso
    ? new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }).format(
        new Date(String(iso)),
      )
    : '–';
export const when = (iso: unknown): string => (iso ? dateTime.format(new Date(String(iso))) : '–');

export function ago(iso: unknown): string {
  if (!iso) return 'never';
  const seconds = Math.round((Date.now() - Date.parse(String(iso))) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} d ago`;
}

export const humanize = (value: unknown): string => {
  const text = String(value ?? '')
    .replaceAll('_', ' ')
    .replaceAll('.', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

export type Tone = 'neutral' | 'info' | 'ok' | 'warn' | 'risk';

const TONES: Record<string, Tone> = {
  reserved: 'info',
  allocated: 'info',
  picking: 'info',
  packed: 'info',
  dispatched: 'ok',
  delivered: 'ok',
  completed: 'ok',
  received: 'neutral',
  awaiting_stock: 'warn',
  partially_reserved: 'warn',
  partially_dispatched: 'warn',
  on_hold: 'risk',
  cancelled: 'neutral',
  paid: 'ok',
  cod: 'ok',
  authorized: 'ok',
  pending: 'warn',
  failed: 'risk',
  refunded: 'neutral',
  processed: 'ok',
  ignored: 'neutral',
  processing: 'info',
  dead: 'risk',
  delivering: 'info',
  held: 'neutral',
  executed: 'ok',
  approved: 'ok',
  rejected: 'neutral',
  requested: 'neutral',
  partially_received: 'warn',
  closed_with_discrepancy: 'warn',
  active: 'ok',
  suspended: 'risk',
  paused: 'warn',
  disconnected: 'risk',
  sellable: 'ok',
  damaged: 'risk',
  quarantine: 'warn',
  expired: 'risk',
  returned: 'neutral',
  success: 'ok',
  denied: 'risk',
  failure: 'warn',
  high: 'risk',
  medium: 'warn',
  low: 'info',
  draft: 'neutral',
  discontinued: 'neutral',
  published: 'ok',
  unpublished: 'neutral',
  waiting: 'warn',
  synced: 'ok',
};

export const toneOf = (status: unknown): Tone => TONES[String(status)] ?? 'neutral';

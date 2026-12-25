import type { Lang } from './types';

export function downloadCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const escape = (v: string | number) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [headers, ...rows].map((r) => r.map(escape).join(',')).join('\n');
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function parseFormattedNumber(raw: string | number | null | undefined): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (raw == null) return 0;
  const cleaned = String(raw).replace(/,/g, '').replace(/[^0-9.-]/g, '').trim();
  if (!cleaned || cleaned === '-' || cleaned === '.') return 0;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

export function parseMoneyInput(raw: string): string {
  // Strip commas, spaces, and any non-numeric characters except a single dot
  const cleaned = String(raw ?? '').replace(/,/g, '').replace(/[^0-9.]/g, '');
  const parts = cleaned.split('.');
  if (parts.length <= 1) return cleaned;
  return `${parts[0]}.${parts.slice(1).join('')}`;
}

export function formatMoneyInput(raw: string): string {
  const clean = parseMoneyInput(raw);
  if (!clean) return '';
  const hasDot = clean.includes('.');
  const [intPartRaw, decPart = ''] = clean.split('.');
  const intNormalized = intPartRaw.replace(/^0+(?=\d)/, '');
  const intFormatted = (intNormalized || '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return hasDot ? `${intFormatted}.${decPart}` : intFormatted;
}

function normalizePhone(phone: string): string {
  let p = phone.replace(/[^\d+]/g, '');
  if (p.startsWith('+')) p = p.slice(1);
  if (p.startsWith('00')) p = p.slice(2);
  return p;
}

export function openWhatsApp(phone: string, message: string) {
  const normalized = normalizePhone(phone);
  const base = normalized
    ? `https://wa.me/${normalized}?text=${encodeURIComponent(message)}`
    : `https://wa.me/?text=${encodeURIComponent(message)}`;
  window.open(base, '_blank', 'noopener,noreferrer');
}

/**
 * Print an element via a clean portal directly under <body>, hiding #root
 * during @media print so position:fixed / overflow:hidden modals never produce blank pages.
 */
export function printElement(sourceEl: HTMLElement | null, mode: 'a4' | 'thermal' = 'a4') {
  if (!sourceEl) {
    window.print();
    return;
  }

  let portal = document.getElementById('mabyaat-print-portal');
  if (!portal) {
    portal = document.createElement('div');
    portal.id = 'mabyaat-print-portal';
    document.body.appendChild(portal);
  }

  portal.innerHTML = '';
  portal.className = mode === 'thermal' ? 'print-portal-thermal' : 'print-portal-a4';

  const clone = sourceEl.cloneNode(true) as HTMLElement;
  clone.classList.remove('overflow-x-auto', 'max-h-[90vh]', 'max-h-[92vh]', 'overflow-y-auto');
  // Remove horizontal scroll wrappers & overflow clipping inside cloned print content so ALL columns fit A4
  clone.querySelectorAll('.overflow-x-auto, .overflow-hidden, .overflow-y-auto').forEach((el) => {
    el.classList.remove('overflow-x-auto', 'overflow-hidden', 'overflow-y-auto');
  });
  portal.appendChild(clone);

  document.body.classList.add('is-printing-portal');

  const cleanup = () => {
    document.body.classList.remove('is-printing-portal');
    if (portal) portal.innerHTML = '';
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);

  // Allow browser layout to settle before opening the print dialog
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      window.print();
      // Fallback cleanup in case afterprint doesn't fire on some mobile browsers
      window.setTimeout(cleanup, 1500);
    });
  });
}

export function printArea() {
  const el = document.querySelector('.print-area') as HTMLElement | null;
  const isThermal = !!el?.classList.contains('print-thermal');
  printElement(el, isThermal ? 'thermal' : 'a4');
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function toLocalDateKey(isoOrDate: string | Date): string {
  const d = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function toLocalMonthKey(isoOrDate: string | Date): string {
  const d = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

export function todayISO(): string {
  return toLocalDateKey(new Date());
}

export function monthISO(): string {
  return toLocalMonthKey(new Date());
}

export function dayBounds(dateISO: string): { start: string; end: string } {
  const [y, m, d] = dateISO.split('-').map(Number);
  const start = new Date(y, m - 1, d, 0, 0, 0, 0).toISOString();
  const end = new Date(y, m - 1, d, 23, 59, 59, 999).toISOString();
  return { start, end };
}

export function monthBounds(monthISOStr: string): { start: string; end: string } {
  const [y, m] = monthISOStr.split('-').map(Number);
  const start = new Date(y, m - 1, 1, 0, 0, 0, 0).toISOString();
  const end = new Date(y, m, 0, 23, 59, 59, 999).toISOString();
  return { start, end };
}

export function inRange(iso: string, start: string, end: string): boolean {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return false;
  return ts >= new Date(start).getTime() && ts <= new Date(end).getTime();
}

export function fmtMoneyPlain(value: number): string {
  return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(value)} UGX`;
}

export function fmtDateForReport(lang: Lang, iso: string): string {
  return new Date(iso).toLocaleString(lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

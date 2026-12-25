import { useMemo, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import { Card, CardHeader } from './ui';
import { t as T, fmtMoney, fmtNumber } from '../lib/i18n';
import { toLocalDateKey } from '../lib/helpers';
import type { Invoice, Lang } from '../lib/types';

interface Props {
  lang: Lang;
  invoices: Invoice[];
  isAdmin: boolean;
}

interface DayBucket {
  key: string;
  label: string;
  sales: number;
  profit: number;
}

export default function SalesChart({ lang, invoices, isAdmin }: Props) {
  const t = (k: Parameters<typeof T>[1]) => T(lang, k);
  const [range, setRange] = useState<7 | 30>(7);
  const [hovered, setHovered] = useState<DayBucket | null>(null);

  const buckets = useMemo(() => {
    const today = new Date();
    const days: DayBucket[] = [];
    const byKey = new Map<string, DayBucket>();

    for (let i = range - 1; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      const key = toLocalDateKey(d);
      const label = `${d.getDate()}/${d.getMonth() + 1}`;
      const bucket: DayBucket = { key, label, sales: 0, profit: 0 };
      days.push(bucket);
      byKey.set(key, bucket);
    }

    for (const inv of invoices) {
      if (inv.returned_at) continue;
      const key = toLocalDateKey(inv.created_at);
      const bucket = byKey.get(key);
      if (!bucket) continue;
      bucket.sales += inv.total;
      const cost = (inv.items ?? []).reduce(
        (s, it) => s + (it.cost_price ?? 0) * Math.max(0, (it.total_units ?? 0) - (it.returned_units ?? 0)),
        0,
      );
      bucket.profit += inv.total - cost;
    }
    return days;
  }, [invoices, range]);

  const maxVal = useMemo(() => {
    let m = 0;
    for (const b of buckets) {
      if (b.sales > m) m = b.sales;
      if (isAdmin && b.profit > m) m = b.profit;
    }
    return m > 0 ? m : 1;
  }, [buckets, isAdmin]);

  const totalSales = buckets.reduce((s, b) => s + b.sales, 0);
  const totalProfit = buckets.reduce((s, b) => s + b.profit, 0);

  const chartHeight = 190;
  const barGroupWidth = range === 7 ? 1 : 0.92;

  return (
    <Card>
      <CardHeader
        title={isAdmin ? t('salesAndProfitChart') : t('salesChartOnly')}
        icon={<BarChart3 className="w-5 h-5 text-teal-600" />}
        action={
          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
            <button
              type="button"
              onClick={() => setRange(7)}
              className={`rounded-md px-3 py-1 text-xs font-medium transition ${
                range === 7
                  ? 'bg-white text-teal-700 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t('last7Days')}
            </button>
            <button
              type="button"
              onClick={() => setRange(30)}
              className={`rounded-md px-3 py-1 text-xs font-medium transition ${
                range === 30
                  ? 'bg-white text-teal-700 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t('last30Days')}
            </button>
          </div>
        }
      />
      <div className="p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs sm:text-sm">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-sm bg-teal-600 inline-block" />
              <span className="text-slate-600">{t('totalSales')}:</span>
              <strong className="text-slate-900 whitespace-nowrap" dir="ltr">
                {fmtMoney(lang, totalSales)}
              </strong>
            </div>
            {isAdmin && (
              <div className="flex items-center gap-2">
                <span className="w-3 h-3 rounded-sm bg-emerald-400 inline-block" />
                <span className="text-slate-600">{t('grossProfit')}:</span>
                <strong className="text-emerald-700 whitespace-nowrap" dir="ltr">
                  {fmtMoney(lang, totalProfit)}
                </strong>
              </div>
            )}
          </div>
          {hovered && (
            <div className="rounded-lg bg-slate-900 text-white px-3 py-1.5 text-xs flex items-center gap-3 shadow-md">
              <span dir="ltr" className="font-semibold text-teal-300">
                {hovered.key}
              </span>
              <span dir="ltr" className="whitespace-nowrap">
                {t('sale')}: {fmtNumber(lang, Math.round(hovered.sales))} UGX
              </span>
              {isAdmin && (
                <span dir="ltr" className="whitespace-nowrap text-emerald-300">
                  {t('grossProfit')}: {fmtNumber(lang, Math.round(hovered.profit))} UGX
                </span>
              )}
            </div>
          )}
        </div>

        <div className="relative w-full overflow-x-auto" dir="ltr">
          <div
            className="flex items-end gap-1 border-b border-slate-200 px-1 pt-4"
            style={{ height: chartHeight + 28, minWidth: range === 30 ? 560 : undefined }}
          >
            {buckets.map((b, idx) => {
              const salesH = b.sales > 0 ? Math.max(4, Math.round((b.sales / maxVal) * chartHeight)) : 0;
              const profitH =
                isAdmin && b.profit > 0
                  ? Math.max(4, Math.round((b.profit / maxVal) * chartHeight))
                  : 0;
              const showLabel = range === 7 || idx % 3 === 0 || idx === buckets.length - 1;
              const isActive = hovered?.key === b.key;

              return (
                <div
                  key={b.key}
                  onMouseEnter={() => setHovered(b)}
                  onMouseLeave={() => setHovered(null)}
                  className={`flex-1 flex flex-col items-center justify-end h-full rounded-t-md transition px-0.5 cursor-pointer ${
                    isActive ? 'bg-teal-50/70' : 'hover:bg-slate-50'
                  }`}
                  style={{ flexGrow: barGroupWidth }}
                >
                  <div className="w-full flex items-end justify-center gap-[2px]" style={{ height: chartHeight }}>
                    <div
                      className={`rounded-t-sm transition-all ${
                        isActive ? 'bg-teal-700' : 'bg-teal-600'
                      } ${isAdmin ? 'w-1/2 max-w-[18px]' : 'w-3/4 max-w-[28px]'}`}
                      style={{ height: salesH }}
                      title={`${b.key} — ${fmtMoney(lang, b.sales)}`}
                    />
                    {isAdmin && (
                      <div
                        className={`rounded-t-sm transition-all w-1/2 max-w-[18px] ${
                          isActive ? 'bg-emerald-500' : 'bg-emerald-400'
                        }`}
                        style={{ height: profitH }}
                        title={`${b.key} — ${fmtMoney(lang, b.profit)}`}
                      />
                    )}
                  </div>
                  <span className="h-5 leading-5 text-[10px] text-slate-500 whitespace-nowrap select-none">
                    {showLabel ? b.label : ''}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </Card>
  );
}

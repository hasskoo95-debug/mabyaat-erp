import { useMemo, useState } from 'react';
import {
  FileBarChart,
  CalendarDays,
  CalendarRange,
  CalendarClock,
  Printer,
  FileSpreadsheet,
  TrendingUp,
  HandCoins,
  ArrowUpFromLine,
} from 'lucide-react';
import {
  Card,
  CardHeader,
  StatCard,
  Field,
  inputClass,
  Button,
  EmptyState,
} from './ui';
import { t as T, fmtMoney, fmtDate } from '../lib/i18n';
import {
  downloadCsv,
  todayISO,
  monthISO,
  dayBounds,
  monthBounds,
  inRange,
  fmtDateForReport,
} from '../lib/helpers';
import type { Invoice, Lang, LedgerEntry, PaymentMethod } from '../lib/types';
import { formatInvoiceNumber } from '../lib/types';

interface Props {
  lang: Lang;
  invoices: Invoice[];
  ledger?: LedgerEntry[];
}

export default function Reports({ lang, invoices, ledger = [] }: Props) {
  const t = (k: Parameters<typeof T>[1]) => T(lang, k);

  const [mode, setMode] = useState<'daily' | 'monthly' | 'range'>('daily');
  const [day, setDay] = useState(todayISO());
  const [month, setMonth] = useState(monthISO());
  const [fromDate, setFromDate] = useState(todayISO());
  const [toDate, setToDate] = useState(todayISO());
  const [methodFilter, setMethodFilter] = useState<'all' | PaymentMethod>('all');

  const bounds = useMemo(() => {
    if (mode === 'daily') return dayBounds(day);
    if (mode === 'monthly') return monthBounds(month);
    const s = fromDate <= toDate ? fromDate : toDate;
    const e = fromDate <= toDate ? toDate : fromDate;
    return {
      start: dayBounds(s).start,
      end: dayBounds(e).end,
    };
  }, [mode, day, month, fromDate, toDate]);

  const periodInvoicesAll = useMemo(
    () =>
      invoices
        .filter((inv) => inRange(inv.created_at, bounds.start, bounds.end) && !inv.returned_at)
        .sort((a, b) => (a.created_at < b.created_at ? 1 : -1)),
    [invoices, bounds],
  );

  const periodInvoices = useMemo(
    () =>
      methodFilter === 'all'
        ? periodInvoicesAll
        : periodInvoicesAll.filter((inv) => inv.payment_method === methodFilter),
    [periodInvoicesAll, methodFilter],
  );

  const summary = useMemo(() => {
    let sales = 0;
    let cash = 0;
    let momo = 0;
    let credit = 0;
    let discounts = 0;
    let cogs = 0;
    let paidPartial = 0;

    for (const inv of periodInvoices) {
      sales += inv.total;
      discounts += inv.discount_amount;
      if (inv.payment_method === 'cash') {
        cash += inv.total;
      } else if (inv.payment_method === 'mobile_money') {
        momo += inv.total;
      } else if (inv.payment_method === 'credit') {
        credit += inv.total;
      } else if (inv.payment_method === 'partial') {
        const paid = Math.min(Math.max(inv.paid_amount ?? 0, 0), inv.total);
        cash += paid;
        paidPartial += paid;
        credit += inv.total - paid;
      }
      for (const it of inv.items ?? []) {
        cogs += (it.cost_price ?? 0) * (it.total_units ?? 0);
      }
    }

    const grossProfit = sales - cogs;
    const profitMargin = sales > 0 ? (grossProfit / sales) * 100 : 0;

    const periodLedger = ledger.filter((e) => inRange(e.created_at, bounds.start, bounds.end));
    const collections = periodLedger
      .filter((e) => e.source === 'debt_settlement' && e.entry_type === 'deposit')
      .reduce((s, e) => s + e.amount, 0);
    const expenses = periodLedger
      .filter((e) => e.source === 'manual' && e.entry_type === 'withdrawal')
      .reduce((s, e) => s + e.amount, 0);

    return {
      sales,
      cash,
      momo,
      credit,
      paidPartial,
      discounts,
      cogs,
      grossProfit,
      profitMargin,
      collections,
      expenses,
    };
  }, [periodInvoices, ledger, bounds]);

  const methodLabel = (m: PaymentMethod) =>
    m === 'cash'
      ? t('cash')
      : m === 'mobile_money'
        ? t('mobileMoney')
        : m === 'partial'
          ? t('partial')
          : t('credit');

  const exportCsv = () => {
    const suffix = mode === 'daily' ? day : mode === 'monthly' ? month : `${fromDate}_to_${toDate}`;
    downloadCsv(
      `sales-report-${suffix}.csv`,
      [
        t('invoiceNo'),
        t('date'),
        t('customerName'),
        t('shopName'),
        t('paymentType'),
        t('subtotal'),
        t('discount'),
        t('total'),
        t('paidNow'),
        t('remainingDebtLabel'),
        t('totalCost'),
        t('grossProfit'),
        t('createdBy'),
      ],
      periodInvoices.map((inv) => {
        const invCost = (inv.items ?? []).reduce(
          (s, it) => s + (it.cost_price ?? 0) * (it.total_units ?? 0),
          0,
        );
        const paid =
          inv.payment_method === 'credit'
            ? 0
            : inv.payment_method === 'partial'
              ? inv.paid_amount
              : inv.total;
        return [
          formatInvoiceNumber(inv.number),
          fmtDate(lang, inv.created_at),
          inv.customer_name,
          inv.shop_name,
          methodLabel(inv.payment_method),
          inv.subtotal,
          inv.discount_amount,
          inv.total,
          paid,
          Math.max(inv.total - paid, 0),
          invCost,
          inv.total - invCost,
          inv.created_by,
        ];
      }),
    );
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader
          title={t('reports')}
          icon={<FileBarChart className="w-5 h-5 text-teal-600" />}
          action={
            <div className="flex items-center gap-2">
              <Button variant="secondary" onClick={exportCsv}>
                <FileSpreadsheet className="w-4 h-4" />
                {t('exportCsv')}
              </Button>
              <Button onClick={() => window.print()}>
                <Printer className="w-4 h-4" />
                {t('printReport')}
              </Button>
            </div>
          }
        />
        <div className="p-5 space-y-5 print-area">
          <div className="flex flex-wrap items-end gap-4 print:hidden">
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => setMode('daily')}
                className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
                  mode === 'daily'
                    ? 'border-teal-500 bg-teal-50 text-teal-700'
                    : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <CalendarDays className="w-4 h-4" />
                {t('dailyReport')}
              </button>
              <button
                type="button"
                onClick={() => setMode('monthly')}
                className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
                  mode === 'monthly'
                    ? 'border-teal-500 bg-teal-50 text-teal-700'
                    : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <CalendarRange className="w-4 h-4" />
                {t('monthlyReport')}
              </button>
              <button
                type="button"
                onClick={() => setMode('range')}
                className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
                  mode === 'range'
                    ? 'border-teal-500 bg-teal-50 text-teal-700'
                    : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <CalendarClock className="w-4 h-4" />
                {t('customRange')}
              </button>
            </div>

            {mode === 'daily' && (
              <Field label={t('pickDate')}>
                <input
                  className={inputClass}
                  type="date"
                  value={day}
                  onChange={(e) => setDay(e.target.value)}
                />
              </Field>
            )}
            {mode === 'monthly' && (
              <Field label={t('pickMonth')}>
                <input
                  className={inputClass}
                  type="month"
                  value={month}
                  onChange={(e) => setMonth(e.target.value)}
                />
              </Field>
            )}
            {mode === 'range' && (
              <>
                <Field label={t('fromDate')}>
                  <input
                    className={inputClass}
                    type="date"
                    value={fromDate}
                    onChange={(e) => setFromDate(e.target.value)}
                  />
                </Field>
                <Field label={t('toDate')}>
                  <input
                    className={inputClass}
                    type="date"
                    value={toDate}
                    onChange={(e) => setToDate(e.target.value)}
                  />
                </Field>
              </>
            )}

            <Field label={t('filterByMethod')}>
              <select
                className={inputClass}
                value={methodFilter}
                onChange={(e) => setMethodFilter(e.target.value as 'all' | PaymentMethod)}
              >
                <option value="all">{t('paymentMethodAll')}</option>
                <option value="cash">{t('cash')}</option>
                <option value="mobile_money">{t('mobileMoney')}</option>
                <option value="credit">{t('credit')}</option>
                <option value="partial">{t('partial')}</option>
              </select>
            </Field>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <StatCard
              label={`${t('totalSales')} (${periodInvoices.length})`}
              value={fmtMoney(lang, summary.sales)}
              icon={<FileBarChart className="w-5 h-5" />}
              tone="teal"
            />
            <StatCard
              label={t('cash')}
              value={fmtMoney(lang, summary.cash)}
              icon={<FileBarChart className="w-5 h-5" />}
              tone="emerald"
            />
            <StatCard
              label={t('mobileMoney')}
              value={fmtMoney(lang, summary.momo)}
              icon={<FileBarChart className="w-5 h-5" />}
              tone="sky"
            />
            <StatCard
              label={t('credit')}
              value={fmtMoney(lang, summary.credit)}
              icon={<FileBarChart className="w-5 h-5" />}
              tone="amber"
            />
            <StatCard
              label={t('totalCost')}
              value={fmtMoney(lang, summary.cogs)}
              icon={<FileBarChart className="w-5 h-5" />}
              tone="slate"
            />
            <StatCard
              label={`${t('grossProfit')} (${summary.profitMargin.toFixed(1)}%)`}
              value={fmtMoney(lang, summary.grossProfit)}
              icon={<TrendingUp className="w-5 h-5" />}
              tone={summary.grossProfit >= 0 ? 'emerald' : 'rose'}
            />
            <StatCard
              label={t('debtCollections')}
              value={fmtMoney(lang, summary.collections)}
              icon={<HandCoins className="w-5 h-5" />}
              tone="teal"
            />
            <StatCard
              label={t('totalExpenses')}
              value={fmtMoney(lang, summary.expenses)}
              icon={<ArrowUpFromLine className="w-5 h-5" />}
              tone="rose"
            />
          </div>

          {summary.discounts > 0 && (
            <p className="text-xs text-slate-500">
              {t('discount')}: <strong dir="ltr">{fmtMoney(lang, summary.discounts)}</strong>
              {summary.paidPartial > 0 && (
                <>
                  {' · '}
                  {t('paidPartial')}: <strong dir="ltr">{fmtMoney(lang, summary.paidPartial)}</strong>
                </>
              )}
            </p>
          )}

          <div>
            <h3 className="text-sm font-semibold text-slate-700 mb-2">{t('reportInvoices')}</h3>
            {periodInvoices.length === 0 ? (
              <EmptyState icon={<FileBarChart className="w-10 h-10" />} text={t('noInvoices')} />
            ) : (
              <div className="overflow-x-auto rounded-xl border border-slate-200">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-slate-50 text-slate-500">
                      <th className="text-start px-4 py-2.5 font-medium">{t('invoiceNo')}</th>
                      <th className="text-start px-4 py-2.5 font-medium">{t('date')}</th>
                      <th className="text-start px-4 py-2.5 font-medium">{t('customerName')}</th>
                      <th className="text-start px-4 py-2.5 font-medium">{t('paymentType')}</th>
                      <th className="text-start px-4 py-2.5 font-medium">{t('total')}</th>
                      <th className="text-start px-4 py-2.5 font-medium">{t('paidNow')}</th>
                      <th className="text-start px-4 py-2.5 font-medium">{t('grossProfit')}</th>
                      <th className="text-start px-4 py-2.5 font-medium">{t('createdBy')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {periodInvoices.map((inv) => {
                      const invCost = (inv.items ?? []).reduce(
                        (s, it) => s + (it.cost_price ?? 0) * (it.total_units ?? 0),
                        0,
                      );
                      const paid =
                        inv.payment_method === 'credit'
                          ? 0
                          : inv.payment_method === 'partial'
                            ? inv.paid_amount
                            : inv.total;
                      return (
                        <tr key={inv.id} className="border-t border-slate-100">
                          <td className="px-4 py-2.5 font-medium text-slate-800" dir="ltr">
                            {formatInvoiceNumber(inv.number)}
                          </td>
                          <td className="px-4 py-2.5 text-slate-500 whitespace-nowrap">
                            {fmtDateForReport(lang, inv.created_at)}
                          </td>
                          <td className="px-4 py-2.5 text-slate-700">
                            {inv.shop_name
                              ? `${inv.shop_name} — ${inv.customer_name}`
                              : inv.customer_name}
                          </td>
                          <td className="px-4 py-2.5 text-slate-600">
                            <span
                              className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                                inv.payment_method === 'credit' || inv.payment_method === 'partial'
                                  ? 'bg-amber-50 text-amber-700'
                                  : inv.payment_method === 'mobile_money'
                                    ? 'bg-sky-50 text-sky-700'
                                    : 'bg-emerald-50 text-emerald-700'
                              }`}
                            >
                              {methodLabel(inv.payment_method)}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 font-bold text-slate-900" dir="ltr">
                            {fmtMoney(lang, inv.total)}
                          </td>
                          <td className="px-4 py-2.5 text-emerald-700" dir="ltr">
                            {fmtMoney(lang, paid)}
                          </td>
                          <td
                            className={`px-4 py-2.5 font-medium ${
                              inv.total - invCost >= 0 ? 'text-emerald-700' : 'text-rose-600'
                            }`}
                            dir="ltr"
                          >
                            {fmtMoney(lang, inv.total - invCost)}
                          </td>
                          <td className="px-4 py-2.5 text-slate-500">{inv.created_by}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </Card>
    </div>
  );
}

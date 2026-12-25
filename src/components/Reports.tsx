import { useMemo, useRef, useState } from 'react';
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
  Wallet,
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
import { DocumentHeader } from './DocumentLayout';
import { t as T, fmtMoney, fmtDate } from '../lib/i18n';
import {
  downloadCsv,
  printElement,
  todayISO,
  monthISO,
  dayBounds,
  monthBounds,
  inRange,
  fmtDateForReport,
} from '../lib/helpers';
import type {
  CompanySettings,
  Invoice,
  Lang,
  LedgerEntry,
  PaymentMethod,
  Product,
  StockMovement,
} from '../lib/types';
import { formatInvoiceNumber } from '../lib/types';

interface Props {
  lang: Lang;
  invoices: Invoice[];
  ledger?: LedgerEntry[];
  movements?: StockMovement[];
  products?: Product[];
  settings?: CompanySettings | null;
  isAdmin?: boolean;
}

export default function Reports({
  lang,
  invoices,
  ledger = [],
  movements = [],
  products = [],
  settings = null,
  isAdmin = true,
}: Props) {
  const t = (k: Parameters<typeof T>[1]) => T(lang, k);

  const [mode, setMode] = useState<'daily' | 'monthly' | 'range'>('daily');
  const [day, setDay] = useState(todayISO());
  const [month, setMonth] = useState(monthISO());
  const [fromDate, setFromDate] = useState(todayISO());
  const [toDate, setToDate] = useState(todayISO());
  const [methodFilter, setMethodFilter] = useState<'all' | PaymentMethod>('all');
  const reportPrintRef = useRef<HTMLDivElement>(null);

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

  const periodLabel =
    mode === 'daily'
      ? day
      : mode === 'monthly'
        ? month
        : `${fromDate <= toDate ? fromDate : toDate} → ${fromDate <= toDate ? toDate : fromDate}`;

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

  const getCashPart = (inv: Invoice) => {
    if (inv.paid_cash != null && inv.paid_momo != null && (inv.paid_cash > 0 || inv.paid_momo > 0)) {
      return inv.paid_cash;
    }
    if (inv.payment_method === 'cash') return inv.total;
    if (inv.payment_method === 'partial') return inv.paid_amount;
    return 0;
  };

  const getMomoPart = (inv: Invoice) => {
    if (inv.paid_cash != null && inv.paid_momo != null && (inv.paid_cash > 0 || inv.paid_momo > 0)) {
      return inv.paid_momo;
    }
    if (inv.payment_method === 'mobile_money') return inv.total;
    return 0;
  };

  const summary = useMemo(() => {
    let sales = 0;
    let salesCash = 0;
    let salesMomo = 0;
    let salesCredit = 0;
    let discounts = 0;
    let cogs = 0;

    for (const inv of periodInvoices) {
      sales += inv.total;
      discounts += inv.discount_amount;
      const cPart = getCashPart(inv);
      const mPart = getMomoPart(inv);
      salesCash += cPart;
      salesMomo += mPart;
      salesCredit += Math.max(inv.total - (cPart + mPart), 0);

      for (const it of inv.items ?? []) {
        const netUnits = Math.max(0, (it.total_units ?? 0) - (it.returned_units ?? 0));
        cogs += (it.cost_price ?? 0) * netUnits;
      }
    }

    // Actual liquidity from debt collections inside the selected period
    const periodLedger = ledger.filter((e) => inRange(e.created_at, bounds.start, bounds.end));
    const collectionsCash = periodLedger
      .filter((e) => e.source === 'debt_settlement' && e.entry_type === 'deposit' && e.account === 'cash')
      .reduce((s, e) => s + e.amount, 0);
    const collectionsMomo = periodLedger
      .filter(
        (e) =>
          e.source === 'debt_settlement' && e.entry_type === 'deposit' && e.account === 'mobile_money',
      )
      .reduce((s, e) => s + e.amount, 0);
    const collections = collectionsCash + collectionsMomo;

    // Refunds reduce actual liquidity
    const refundsCash = periodLedger
      .filter((e) => e.source === 'refund' && e.entry_type === 'withdrawal' && e.account === 'cash')
      .reduce((s, e) => s + e.amount, 0);
    const refundsMomo = periodLedger
      .filter(
        (e) => e.source === 'refund' && e.entry_type === 'withdrawal' && e.account === 'mobile_money',
      )
      .reduce((s, e) => s + e.amount, 0);

    // Expenses vs Personal Withdrawals
    const operatingExpenses = periodLedger
      .filter(
        (e) =>
          e.source === 'manual' &&
          e.entry_type === 'withdrawal' &&
          e.category === 'operating_expense',
      )
      .reduce((s, e) => s + e.amount, 0);
    const personalWithdrawals = periodLedger
      .filter(
        (e) =>
          e.source === 'manual' &&
          e.entry_type === 'withdrawal' &&
          e.category === 'personal_withdrawal',
      )
      .reduce((s, e) => s + e.amount, 0);
    const totalManualWithdrawals = periodLedger
      .filter((e) => e.source === 'manual' && e.entry_type === 'withdrawal')
      .reduce((s, e) => s + e.amount, 0);

    // Stock damage / shortage losses in the period
    const damageLosses = movements
      .filter(
        (m) =>
          m.movement_type === 'adjustment_loss' &&
          inRange(m.created_at, bounds.start, bounds.end),
      )
      .reduce((s, m) => {
        if (m.total_cost && Number(m.total_cost) > 0) return s + Number(m.total_cost);
        const prod = products.find((p) => p.id === m.product_id);
        return s + m.quantity_units * (prod?.cost_price ?? 0);
      }, 0);

    const cashLiquidity = salesCash + collectionsCash - refundsCash;
    const momoLiquidity = salesMomo + collectionsMomo - refundsMomo;
    const remainingCredit = Math.max(0, salesCredit - collections);

    const grossProfit = sales - cogs;
    const netProfit = grossProfit - operatingExpenses - damageLosses;
    const profitMargin = sales > 0 ? (grossProfit / sales) * 100 : 0;

    return {
      sales,
      salesCash,
      salesMomo,
      cashLiquidity,
      momoLiquidity,
      remainingCredit,
      collections,
      discounts,
      cogs,
      grossProfit,
      netProfit,
      profitMargin,
      operatingExpenses,
      personalWithdrawals,
      damageLosses,
      totalManualWithdrawals,
    };
  }, [periodInvoices, ledger, movements, products, bounds]);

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
        t('paidCashNow'),
        t('paidMomoNow'),
        t('remainingDebtLabel'),
        ...(isAdmin ? [t('totalCost'), t('grossProfit')] : []),
        t('createdBy'),
      ],
      periodInvoices.map((inv) => {
        const invCost = (inv.items ?? []).reduce(
          (s, it) => s + (it.cost_price ?? 0) * Math.max(0, (it.total_units ?? 0) - (it.returned_units ?? 0)),
          0,
        );
        const cPart = getCashPart(inv);
        const mPart = getMomoPart(inv);
        return [
          formatInvoiceNumber(inv.number),
          fmtDate(lang, inv.created_at),
          inv.customer_name,
          inv.shop_name,
          methodLabel(inv.payment_method),
          inv.subtotal,
          inv.discount_amount,
          inv.total,
          cPart,
          mPart,
          Math.max(inv.total - (cPart + mPart), 0),
          ...(isAdmin ? [invCost, inv.total - invCost] : []),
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
            <div className="flex items-center gap-2 print:hidden">
              <Button variant="secondary" onClick={exportCsv}>
                <FileSpreadsheet className="w-4 h-4" />
                {t('exportCsv')}
              </Button>
              <Button onClick={() => printElement(reportPrintRef.current, 'a4')}>
                <Printer className="w-4 h-4" />
                {t('printReport')}
              </Button>
            </div>
          }
        />
        <div ref={reportPrintRef} className="p-5 space-y-5 print-area">
          {/* Official Print Header (shown on paper / PDF only) */}
          <div className="print-only-header">
            <DocumentHeader
              lang={lang}
              settings={settings}
              titleAr="تقرير المبيعات والأرباح والسيولة"
              titleEn="Sales, Profit & Liquidity Report"
              docNumber={periodLabel}
            />
            <p className="text-xs mb-3">
              {t('reportPeriod')}: <strong dir="ltr">{periodLabel}</strong> · {t('printedAt')}:{' '}
              <span dir="ltr">{fmtDate(lang, new Date().toISOString())}</span>
            </p>
          </div>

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
              label={t('cashLiquidity')}
              value={fmtMoney(lang, summary.cashLiquidity)}
              icon={<Wallet className="w-5 h-5" />}
              tone="emerald"
            />
            <StatCard
              label={t('momoLiquidity')}
              value={fmtMoney(lang, summary.momoLiquidity)}
              icon={<Wallet className="w-5 h-5" />}
              tone="sky"
            />
            <StatCard
              label={t('remainingCredit')}
              value={fmtMoney(lang, summary.remainingCredit)}
              icon={<HandCoins className="w-5 h-5" />}
              tone="amber"
            />
            <StatCard
              label={t('debtCollections')}
              value={fmtMoney(lang, summary.collections)}
              icon={<HandCoins className="w-5 h-5" />}
              tone="teal"
            />
            {isAdmin && (
              <>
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
                  label={t('operatingExpense')}
                  value={fmtMoney(lang, summary.operatingExpenses)}
                  icon={<ArrowUpFromLine className="w-5 h-5" />}
                  tone="rose"
                />
                <StatCard
                  label={t('damageLosses')}
                  value={fmtMoney(lang, summary.damageLosses)}
                  icon={<ArrowUpFromLine className="w-5 h-5" />}
                  tone="rose"
                />
                <StatCard
                  label={t('personalWithdrawals')}
                  value={fmtMoney(lang, summary.personalWithdrawals)}
                  icon={<ArrowUpFromLine className="w-5 h-5" />}
                  tone="amber"
                />
                <StatCard
                  label={t('netProfit')}
                  value={fmtMoney(lang, summary.netProfit)}
                  icon={<TrendingUp className="w-5 h-5" />}
                  tone={summary.netProfit >= 0 ? 'emerald' : 'rose'}
                />
              </>
            )}
          </div>

          {summary.discounts > 0 && (
            <p className="text-xs text-slate-600">
              {t('discount')}: <strong dir="ltr">{fmtMoney(lang, summary.discounts)}</strong>
            </p>
          )}

          <div>
            <h3 className="text-sm font-semibold text-slate-800 mb-2">{t('reportInvoices')}</h3>
            {periodInvoices.length === 0 ? (
              <EmptyState icon={<FileBarChart className="w-10 h-10" />} text={t('noInvoices')} />
            ) : (
              <div className="overflow-x-auto rounded-xl border border-slate-200">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-slate-100 text-slate-700">
                      <th className="text-start px-3 py-2.5 font-semibold">{t('invoiceNo')}</th>
                      <th className="text-start px-3 py-2.5 font-semibold">{t('date')}</th>
                      <th className="text-start px-3 py-2.5 font-semibold">{t('customerName')}</th>
                      <th className="text-start px-3 py-2.5 font-semibold">{t('paymentType')}</th>
                      <th className="text-start px-3 py-2.5 font-semibold">{t('total')}</th>
                      <th className="text-start px-3 py-2.5 font-semibold">{t('paidCashNow')}</th>
                      <th className="text-start px-3 py-2.5 font-semibold">{t('paidMomoNow')}</th>
                      <th className="text-start px-3 py-2.5 font-semibold">{t('remainingDebtLabel')}</th>
                      {isAdmin && (
                        <th className="text-start px-3 py-2.5 font-semibold">{t('grossProfit')}</th>
                      )}
                      <th className="text-start px-3 py-2.5 font-semibold">{t('createdBy')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {periodInvoices.map((inv) => {
                      const invCost = (inv.items ?? []).reduce(
                        (s, it) =>
                          s +
                          (it.cost_price ?? 0) *
                            Math.max(0, (it.total_units ?? 0) - (it.returned_units ?? 0)),
                        0,
                      );
                      const cPart = getCashPart(inv);
                      const mPart = getMomoPart(inv);
                      const rem = Math.max(inv.total - (cPart + mPart), 0);
                      return (
                        <tr key={inv.id} className="border-t border-slate-200">
                          <td className="px-3 py-2.5 font-bold text-slate-900 whitespace-nowrap" dir="ltr">
                            {formatInvoiceNumber(inv.number)}
                          </td>
                          <td className="px-3 py-2.5 text-slate-700 whitespace-nowrap">
                            {fmtDateForReport(lang, inv.created_at)}
                          </td>
                          <td className="px-3 py-2.5 text-slate-800">
                            {inv.shop_name
                              ? `${inv.shop_name} — ${inv.customer_name}`
                              : inv.customer_name}
                          </td>
                          <td className="px-3 py-2.5 text-slate-700 whitespace-nowrap">
                            {methodLabel(inv.payment_method)}
                          </td>
                          <td className="px-3 py-2.5 font-bold text-slate-900 whitespace-nowrap" dir="ltr">
                            {fmtMoney(lang, inv.total)}
                          </td>
                          <td className="px-3 py-2.5 text-emerald-700 whitespace-nowrap" dir="ltr">
                            {cPart > 0 ? fmtMoney(lang, cPart) : '—'}
                          </td>
                          <td className="px-3 py-2.5 text-sky-700 whitespace-nowrap" dir="ltr">
                            {mPart > 0 ? fmtMoney(lang, mPart) : '—'}
                          </td>
                          <td className="px-3 py-2.5 text-amber-700 whitespace-nowrap" dir="ltr">
                            {rem > 0 ? fmtMoney(lang, rem) : '—'}
                          </td>
                          {isAdmin && (
                            <td
                              className={`px-3 py-2.5 font-semibold whitespace-nowrap ${
                                inv.total - invCost >= 0 ? 'text-emerald-700' : 'text-rose-600'
                              }`}
                              dir="ltr"
                            >
                              {fmtMoney(lang, inv.total - invCost)}
                            </td>
                          )}
                          <td className="px-3 py-2.5 text-slate-600">{inv.created_by}</td>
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

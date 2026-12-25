import { useMemo } from 'react';
import {
  LayoutDashboard,
  Wallet,
  Landmark,
  ShieldCheck,
  HandCoins,
  Boxes,
  Plus,
  ReceiptText,
  Users as UsersIcon,
  AlertTriangle,
  ShoppingCart,
} from 'lucide-react';
import { Card, CardHeader, StatCard, EmptyState, Button } from './ui';
import SalesChart from './SalesChart';
import { t as T, fmtMoney, fmtDate, fmtNumber } from '../lib/i18n';
import { dayBounds, inRange, todayISO } from '../lib/helpers';
import type { Invoice, Lang, Product, Customer, TabKey } from '../lib/types';
import { formatInvoiceNumber } from '../lib/types';

interface Props {
  lang: Lang;
  products: Product[];
  customers: Customer[];
  invoices: Invoice[];
  cashBalance: number;
  momoBalance: number;
  isAdmin: boolean;
  goTo: (tab: TabKey) => void;
}

export default function Dashboard({
  lang,
  products,
  customers,
  invoices,
  cashBalance,
  momoBalance,
  isAdmin,
  goTo,
}: Props) {
  const t = (k: Parameters<typeof T>[1]) => T(lang, k);
  const bounds = dayBounds(todayISO());

  const todayInvoices = invoices.filter(
    (inv) => inRange(inv.created_at, bounds.start, bounds.end) && !inv.returned_at,
  );
  const todaySales = todayInvoices.reduce((s, i) => s + i.total, 0);
  const totalDebt = customers.reduce((s, c) => s + c.unpaid_debt, 0);
  const inventoryValue = products.reduce((s, p) => s + p.cost_price * p.stock_units, 0);
  const lowStock = products.filter((p) => p.min_stock_units > 0 && p.stock_units <= p.min_stock_units);

  const topProducts = useMemo(() => {
    const sold = new Map<string, { name: string; units: number }>();
    for (const inv of invoices) {
      if (inv.returned_at) continue;
      for (const it of inv.items ?? []) {
        const cur = sold.get(it.product_id) ?? { name: it.product_name, units: 0 };
        cur.units += it.total_units;
        sold.set(it.product_id, cur);
      }
    }
    return [...sold.values()].sort((a, b) => b.units - a.units).slice(0, 5);
  }, [invoices]);

  return (
    <div className="space-y-6">
      {lowStock.length > 0 && (
        <div className="rounded-2xl bg-rose-600 text-white px-5 py-4 shadow-sm flex items-start gap-3">
          <AlertTriangle className="w-6 h-6 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold">{t('lowStockAlert')}</p>
            <p className="text-sm text-rose-100 mt-1">
              {lowStock.map((p) => `${p.name} (${fmtNumber(lang, p.stock_units)})`).join(' · ')}
            </p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard label={t('todaySales')} value={fmtMoney(lang, todaySales)} icon={<LayoutDashboard className="w-5 h-5" />} tone="teal" />
        <StatCard label={t('totalDebt')} value={fmtMoney(lang, totalDebt)} icon={<HandCoins className="w-5 h-5" />} tone="rose" />
        {isAdmin && (
          <StatCard label={t('inventoryValue')} value={fmtMoney(lang, inventoryValue)} icon={<Boxes className="w-5 h-5" />} tone="amber" />
        )}
        <StatCard label={t('cashBalance')} value={fmtMoney(lang, cashBalance)} icon={<Wallet className="w-5 h-5" />} tone="emerald" />
        <StatCard label={t('mobileMoneyBalance')} value={fmtMoney(lang, momoBalance)} icon={<Landmark className="w-5 h-5" />} tone="sky" />
        <StatCard label={t('totalBalance')} value={fmtMoney(lang, cashBalance + momoBalance)} icon={<ShieldCheck className="w-5 h-5" />} tone="teal" />
        <StatCard label={t('totalInvoices')} value={fmtNumber(lang, invoices.length)} icon={<ReceiptText className="w-5 h-5" />} tone="slate" />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        <Card className="lg:col-span-2">
          <CardHeader title={t('recentInvoices')} icon={<ShoppingCart className="w-5 h-5 text-teal-600" />} />
          {invoices.length === 0 ? (
            <EmptyState icon={<ShoppingCart className="w-10 h-10" />} text={t('noInvoicesYet')} />
          ) : (
            <ul className="divide-y divide-slate-50">
              {invoices.slice(0, 6).map((inv) => (
                <li key={inv.id} className="px-5 py-3.5 flex items-center justify-between gap-3">
                  <div>
                    <p className="font-medium text-slate-800 text-sm" dir="ltr">
                      {formatInvoiceNumber(inv.number)}
                      {inv.returned_at && (
                        <span className="ms-2 rounded-full bg-slate-100 text-slate-500 px-2 py-0.5 text-xs">
                          {t('returned')}
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-slate-400">
                      {inv.shop_name ? `${inv.shop_name} — ` : ''}{inv.customer_name} · {fmtDate(lang, inv.created_at)}
                    </p>
                  </div>
                  <span className="font-bold text-slate-900" dir="ltr">{fmtMoney(lang, inv.total)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader title={t('quickActions')} icon={<Plus className="w-5 h-5 text-teal-600" />} />
            <div className="p-5 grid grid-cols-2 gap-3">
              <Button onClick={() => goTo('invoices')}><Plus className="w-4 h-4" />{t('newInvoice')}</Button>
              <Button variant="secondary" onClick={() => goTo('inventory')}><Boxes className="w-4 h-4" />{t('inventory')}</Button>
              <Button variant="secondary" onClick={() => goTo('customers')}><UsersIcon className="w-4 h-4" />{t('customers')}</Button>
              <Button variant="secondary" onClick={() => goTo('ledger')}><Wallet className="w-4 h-4" />{t('ledger')}</Button>
            </div>
          </Card>

          <Card>
            <CardHeader title={t('topProducts')} icon={<Boxes className="w-5 h-5 text-teal-600" />} />
            {topProducts.length === 0 ? (
              <EmptyState icon={<Boxes className="w-10 h-10" />} text={t('noSalesYet')} />
            ) : (
              <ul className="p-5 pt-1 space-y-2">
                {topProducts.map((p, i) => (
                  <li key={p.name} className="flex items-center justify-between gap-3 text-sm">
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="w-6 h-6 shrink-0 rounded-full bg-teal-50 text-teal-700 text-xs font-bold flex items-center justify-center">
                        {i + 1}
                      </span>
                      <span className="truncate text-slate-700">{p.name}</span>
                    </span>
                    <span className="text-slate-500 whitespace-nowrap" dir="ltr">
                      {fmtNumber(lang, p.units)} {t('unitsSold')}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>

      <SalesChart lang={lang} invoices={invoices} isAdmin={isAdmin} />
    </div>
  );
}

import { useState } from 'react';
import {
  ShoppingCart,
  Plus,
  Trash2,
  Printer,
  MessageCircle,
  Undo2,
  FileSpreadsheet,
  ReceiptText,
  HandCoins,
} from 'lucide-react';
import {
  Card,
  CardHeader,
  Field,
  inputClass,
  Button,
  Modal,
  EmptyState,
  ErrorBanner,
  SearchInput,
  Autocomplete,
} from './ui';
import CollectPaymentModal from './CollectPaymentModal';
import {
  DocumentHeader,
  CustomerBox,
  DocInfoRow,
  ItemsTable,
  TotalsBox,
  SignatureRow,
  DocumentFooter,
} from './DocumentLayout';
import { t as T, fmtMoney, fmtDate, fmtNumber } from '../lib/i18n';
import { friendlyError } from '../lib/supabase';
import { createInvoice, fetchInvoiceById, returnInvoice, deleteInvoice } from '../lib/api';
import { downloadCsv, openWhatsApp, printArea, todayISO } from '../lib/helpers';
import type {
  AppUser,
  CompanySettings,
  Customer,
  Invoice,
  Lang,
  PriceTier,
  Product,
  PaymentMethod,
} from '../lib/types';
import { formatInvoiceNumber } from '../lib/types';

interface Props {
  lang: Lang;
  products: Product[];
  customers: Customer[];
  invoices: Invoice[];
  currentUser: AppUser;
  settings: CompanySettings | null;
  reload: () => Promise<void>;
  onOfflineQueued?: () => void;
}

interface Line {
  key: number;
  product_id: string;
  mode: 'pack' | 'unit';
  tier: PriceTier;
  qty: string;
}

let lineKey = 1;

export default function Invoices({
  lang,
  products,
  customers,
  invoices,
  currentUser,
  settings,
  reload,
  onOfflineQueued,
}: Props) {
  const t = (k: Parameters<typeof T>[1]) => T(lang, k);
  const isAdmin = currentUser.role === 'admin';

  const [showBuilder, setShowBuilder] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');

  const [customerId, setCustomerId] = useState('');
  const [lines, setLines] = useState<Line[]>([
    { key: 1, product_id: '', mode: 'unit', tier: 'regular', qty: '1' },
  ]);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash');
  const [momoRef, setMomoRef] = useState('');
  const [discountPercent, setDiscountPercent] = useState('0');
  const [paidNow, setPaidNow] = useState('');

  const [printing, setPrinting] = useState<Invoice | null>(null);
  const [printingOfflineRef, setPrintingOfflineRef] = useState<string | null>(null);
  const [printMode, setPrintMode] = useState<'a4' | 'thermal'>('a4');
  const [showCollect, setShowCollect] = useState(false);

  const customer = customers.find((c) => c.id === customerId) ?? null;

  const lineCalc = (line: Line) => {
    const p = products.find((x) => x.id === line.product_id);
    if (!p) return { qtyUnits: 0, unitPrice: 0, subtotal: 0, stock: 0 };
    const n = Math.max(0, Number(line.qty) || 0);
    const qtyUnits = line.mode === 'pack' ? n * p.units_per_pack : Math.floor(n);
    const unitPrice = line.tier === 'warehouse' ? p.warehouse_price : p.regular_price;
    return { qtyUnits, unitPrice, subtotal: qtyUnits * unitPrice, stock: p.stock_units };
  };

  const subtotal = lines.reduce((s, l) => s + lineCalc(l).subtotal, 0);
  const discount = Math.round(
    (subtotal * Math.min(100, Math.max(0, Number(discountPercent) || 0))) / 100,
  );
  const total = subtotal - discount;
  const paidNowNum = Math.max(0, Number(paidNow) || 0);
  const remainingDebt = Math.max(0, total - paidNowNum);
  const partialInvalid = paymentMethod === 'partial' && (paidNowNum <= 0 || paidNowNum >= total);

  const creditLimitExceeded =
    !!customer &&
    (paymentMethod === 'credit' || paymentMethod === 'partial') &&
    customer.credit_limit > 0 &&
    customer.unpaid_debt + (paymentMethod === 'credit' ? total : remainingDebt) >
      customer.credit_limit;

  const resetBuilder = () => {
    lineKey = 1;
    setCustomerId('');
    setLines([{ key: 1, product_id: '', mode: 'unit', tier: 'regular', qty: '1' }]);
    setPaymentMethod('cash');
    setMomoRef('');
    setDiscountPercent('0');
    setPaidNow('');
  };

  const openBuilder = () => {
    resetBuilder();
    setError('');
    setShowBuilder(true);
  };

  const customerPhone = (id: string) => customers.find((c) => c.id === id)?.phone ?? '';

  const submit = async () => {
    setError('');
    if (!customerId) {
      setError(t('selectCustomerFirst'));
      return;
    }
    const items = lines
      .filter((l) => l.product_id && Number(l.qty) > 0)
      .map((l) => {
        const c = lineCalc(l);
        return {
          product_id: l.product_id,
          packs: l.mode === 'pack' ? Math.floor(Number(l.qty)) : 0,
          units: l.mode === 'unit' ? Math.floor(Number(l.qty)) : 0,
          unit_price: c.unitPrice,
          tier: l.tier,
        };
      });
    if (items.length === 0) {
      setError(t('emptyCart'));
      return;
    }
    if (partialInvalid) {
      setError(t('invalidPartial'));
      return;
    }
    setBusy(true);
    try {
      const res = await createInvoice({
        customer_id: customerId,
        payment_method: paymentMethod,
        discount_percent: Math.min(100, Math.max(0, Number(discountPercent) || 0)),
        payment_reference: momoRef.trim(),
        items,
        paid_amount: paymentMethod === 'partial' ? paidNowNum : undefined,
        created_by: currentUser.username,
      });
      setShowBuilder(false);
      if (res.offline) {
        onOfflineQueued?.();
        setPrintingOfflineRef(res.client_ref);
        const cust = customers.find((c) => c.id === customerId);
        if (cust) {
          setPrinting({
            id: res.id,
            number: 0,
            customer_id: cust.id,
            customer_name: cust.name,
            shop_name: cust.shop_name,
            payment_method: paymentMethod,
            payment_reference: momoRef.trim(),
            subtotal,
            discount_percent: Number(discountPercent) || 0,
            discount_amount: discount,
            total,
            paid_amount:
              paymentMethod === 'partial'
                ? paidNowNum
                : paymentMethod === 'credit'
                  ? 0
                  : total,
            created_by: currentUser.username,
            returned_at: null,
            created_at: new Date().toISOString(),
            items: lines
              .filter((l) => l.product_id && Number(l.qty) > 0)
              .map((l) => {
                const p = products.find((x) => x.id === l.product_id)!;
                const c = lineCalc(l);
                return {
                  product_id: p.id,
                  product_name: p.name,
                  product_code: p.product_code,
                  packs: l.mode === 'pack' ? Math.floor(Number(l.qty)) : 0,
                  units: l.mode === 'unit' ? Math.floor(Number(l.qty)) : 0,
                  total_units: c.qtyUnits,
                  tier: l.tier,
                  unit_price: c.unitPrice,
                  cost_price: p.cost_price,
                  line_subtotal: c.subtotal,
                };
              }),
          });
        }
        return;
      }

      setPrintingOfflineRef(null);
      await reload();
      const saved = await fetchInvoiceById(res.id).catch(() => null);
      if (saved) {
        setPrinting(saved);
      } else {
        const cust = customers.find((c) => c.id === customerId);
        if (cust) {
          setPrinting({
            id: res.id,
            number: invoices.length > 0 ? invoices[0].number + 1 : 1,
            customer_id: cust.id,
            customer_name: cust.name,
            shop_name: cust.shop_name,
            payment_method: paymentMethod,
            payment_reference: momoRef.trim(),
            subtotal,
            discount_percent: Number(discountPercent) || 0,
            discount_amount: discount,
            total,
            paid_amount:
              paymentMethod === 'partial'
                ? paidNowNum
                : paymentMethod === 'credit'
                  ? 0
                  : total,
            created_by: currentUser.username,
            returned_at: null,
            created_at: new Date().toISOString(),
            items: lines
              .filter((l) => l.product_id && Number(l.qty) > 0)
              .map((l) => {
                const p = products.find((x) => x.id === l.product_id)!;
                const c = lineCalc(l);
                return {
                  product_id: p.id,
                  product_name: p.name,
                  product_code: p.product_code,
                  packs: l.mode === 'pack' ? Math.floor(Number(l.qty)) : 0,
                  units: l.mode === 'unit' ? Math.floor(Number(l.qty)) : 0,
                  total_units: c.qtyUnits,
                  tier: l.tier,
                  unit_price: c.unitPrice,
                  cost_price: p.cost_price,
                  line_subtotal: c.subtotal,
                };
              }),
          });
        }
      }
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    } finally {
      setBusy(false);
    }
  };

  const doReturn = async (inv: Invoice) => {
    if (!confirm(t('returnConfirm'))) return;
    setError('');
    try {
      await returnInvoice(inv.id, currentUser.username);
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    }
  };

  const doDelete = async (inv: Invoice) => {
    if (!confirm(t('deleteInvoiceConfirm'))) return;
    setError('');
    try {
      await deleteInvoice(inv.id, currentUser.username);
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    }
  };

  const methodLabel = (m: PaymentMethod) =>
    m === 'cash'
      ? t('cash')
      : m === 'mobile_money'
        ? t('mobileMoney')
        : m === 'partial'
          ? t('partial')
          : t('credit');

  const invoiceText = (inv: Invoice) =>
    [
      `${t('appName')} — ${t('invoice')} ${formatInvoiceNumber(inv.number)}`,
      `${t('date')}: ${fmtDate(lang, inv.created_at)}`,
      `${t('customerName')}: ${inv.customer_name}${inv.shop_name ? ` (${inv.shop_name})` : ''}`,
      ...(inv.items ?? []).map((it) => {
        const codeStr = it.product_code != null ? `${it.product_code} - ` : '';
        const qtyStr =
          it.packs > 0
            ? `${it.packs} ${t('packsCount')} (${it.total_units} ${t('unitsSold')})`
            : `${it.total_units} ${t('unitsSold')}`;
        return `${codeStr}${it.product_name}: ${qtyStr} × ${fmtMoney(lang, it.unit_price)} = ${fmtMoney(lang, it.line_subtotal)}`;
      }),
      `${t('subtotal')}: ${fmtMoney(lang, inv.subtotal)}`,
      `${t('discount')}: ${fmtMoney(lang, inv.discount_amount)}`,
      `${t('total')}: ${fmtMoney(lang, inv.total)}`,
      `${t('paidNow')}: ${fmtMoney(lang, inv.paid_amount)}`,
      `${t('remainingDebt')}: ${fmtMoney(lang, Math.max(inv.total - inv.paid_amount, 0))}`,
      `${t('paymentMethod')}: ${methodLabel(inv.payment_method)}`,
      `${t('createdBy')}: ${inv.created_by}`,
    ].join('\n');

  const filteredInvoices = (() => {
    const q = search.trim().toLowerCase();
    if (!q) return invoices;
    return invoices.filter(
      (inv) =>
        formatInvoiceNumber(inv.number).toLowerCase().includes(q) ||
        inv.customer_name.toLowerCase().includes(q) ||
        inv.shop_name.toLowerCase().includes(q),
    );
  })();

  const customerOptions = customers.map((c) => ({
    value: c.id,
    label: c.shop_name ? `${c.shop_name} — ${c.name}` : c.name,
    sublabel: [c.phone].filter(Boolean).join(' · '),
    keywords: `${c.shop_name} ${c.name} ${c.phone}`,
    right: c.unpaid_debt > 0 ? fmtMoney(lang, c.unpaid_debt) : undefined,
  }));

  const exportCsv = () => {
    downloadCsv(
      `invoices-${todayISO()}.csv`,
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
        t('createdBy'),
        t('status'),
      ],
      invoices.map((inv) => [
        formatInvoiceNumber(inv.number),
        fmtDate(lang, inv.created_at),
        inv.customer_name,
        inv.shop_name,
        methodLabel(inv.payment_method),
        inv.subtotal,
        inv.discount_amount,
        inv.total,
        inv.paid_amount,
        Math.max(inv.total - inv.paid_amount, 0),
        inv.created_by,
        inv.returned_at ? t('returned') : '',
      ]),
    );
  };

  const productOptions = products.map((p) => ({
    value: p.id,
    label: p.product_code != null ? `${p.product_code} — ${p.name}` : p.name,
    sublabel: `${fmtMoney(lang, p.regular_price)} · ${fmtNumber(lang, p.stock_units)} ${t('available')}`,
    keywords: `${p.name} ${p.product_code ?? ''}`,
  }));

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader
          title={t('invoices')}
          icon={<ReceiptText className="w-5 h-5 text-teal-600" />}
          action={
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" onClick={exportCsv}>
                <FileSpreadsheet className="w-4 h-4" />
                {t('exportCsv')}
              </Button>
              <Button variant="secondary" onClick={() => setShowCollect(true)}>
                <HandCoins className="w-4 h-4 text-teal-600" />
                {t('collectionReceipt')}
              </Button>
              <Button onClick={openBuilder}>
                <Plus className="w-4 h-4" />
                {t('newInvoice')}
              </Button>
            </div>
          }
        />
        {error && !showBuilder && (
          <div className="px-5 pt-4">
            <ErrorBanner message={error} />
          </div>
        )}
        {invoices.length > 0 && (
          <div className="px-5 pt-4">
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder={t('searchPlaceholderInvoices')}
            />
          </div>
        )}
        {invoices.length === 0 ? (
          <EmptyState icon={<ShoppingCart className="w-10 h-10" />} text={t('noInvoices')} />
        ) : filteredInvoices.length === 0 ? (
          <EmptyState icon={<ShoppingCart className="w-10 h-10" />} text={t('noResults')} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-slate-500 border-b border-slate-100 text-xs">
                  <th className="text-start px-4 py-3 font-medium">{t('invoiceNo')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('customerName')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('paymentType')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('subtotal')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('discount')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('total')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('createdBy')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {filteredInvoices.map((inv) => (
                  <tr
                    key={inv.id}
                    className={`border-b border-slate-50 hover:bg-slate-50/60 transition ${
                      inv.returned_at ? 'opacity-50' : ''
                    }`}
                  >
                    <td className="px-4 py-3.5 whitespace-nowrap">
                      <p className="font-medium text-slate-800" dir="ltr">
                        {formatInvoiceNumber(inv.number)}
                      </p>
                      <p className="text-xs text-slate-400">{fmtDate(lang, inv.created_at)}</p>
                    </td>
                    <td className="px-4 py-3.5 text-slate-700">
                      {inv.shop_name && <p className="font-medium">{inv.shop_name}</p>}
                      <p className="text-xs text-slate-400">{inv.customer_name}</p>
                    </td>
                    <td className="px-4 py-3.5 whitespace-nowrap">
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
                      {inv.returned_at && (
                        <span className="ms-1 rounded-full bg-slate-100 text-slate-500 px-2 py-0.5 text-xs">
                          {t('returned')}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-slate-600 whitespace-nowrap" dir="ltr">
                      {fmtMoney(lang, inv.subtotal)}
                    </td>
                    <td className="px-4 py-3.5 text-slate-600 whitespace-nowrap" dir="ltr">
                      {fmtMoney(lang, inv.discount_amount)}
                    </td>
                    <td className="px-4 py-3.5 font-bold text-slate-900 whitespace-nowrap" dir="ltr">
                      {fmtMoney(lang, inv.total)}
                    </td>
                    <td className="px-4 py-3.5 text-slate-500">{inv.created_by}</td>
                    <td className="px-4 py-3.5">
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => {
                            setPrintingOfflineRef(null);
                            setPrinting(inv);
                          }}
                          className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 transition"
                          title={t('printInvoice')}
                        >
                          <Printer className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() =>
                            openWhatsApp(customerPhone(inv.customer_id), invoiceText(inv))
                          }
                          className="p-2 rounded-lg text-emerald-600 hover:bg-emerald-50 transition"
                          title={t('sendWhatsApp')}
                        >
                          <MessageCircle className="w-4 h-4" />
                        </button>
                        {isAdmin && !inv.returned_at && (
                          <button
                            onClick={() => doReturn(inv)}
                            className="p-2 rounded-lg text-rose-500 hover:bg-rose-50 transition"
                            title={t('salesReturn')}
                          >
                            <Undo2 className="w-4 h-4" />
                          </button>
                        )}
                        {isAdmin && !inv.returned_at && (
                          <button
                            onClick={() => doDelete(inv)}
                            className="p-2 rounded-lg text-rose-500 hover:bg-rose-50 transition"
                            title={t('deleteInvoice')}
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={showBuilder} onClose={() => setShowBuilder(false)} title={t('newInvoice')}>
        <div className="space-y-4">
          <Field label={t('selectCustomer')}>
            <Autocomplete
              options={customerOptions}
              value={customerId}
              onSelect={setCustomerId}
              placeholder={t('searchPlaceholderCustomers')}
              emptyText={t('noResults')}
            />
          </Field>
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-medium text-slate-600">{t('itemsSold')}</span>
              <Button
                variant="secondary"
                onClick={() =>
                  setLines([
                    ...lines,
                    { key: ++lineKey, product_id: '', mode: 'unit', tier: 'regular', qty: '1' },
                  ])
                }
              >
                <Plus className="w-4 h-4" />
                {t('addItem')}
              </Button>
            </div>
            <div className="space-y-3">
              {lines.map((line) => {
                const calc = lineCalc(line);
                const p = products.find((x) => x.id === line.product_id);
                return (
                  <div key={line.key} className="rounded-xl border border-slate-200 p-3 space-y-3">
                    <div className="flex items-center gap-2">
                      <div className="flex-1">
                        <Autocomplete
                          options={productOptions}
                          value={line.product_id}
                          onSelect={(v) =>
                            setLines(
                              lines.map((l) => (l.key === line.key ? { ...l, product_id: v } : l)),
                            )
                          }
                          placeholder={t('searchPlaceholderProducts')}
                          emptyText={t('noResults')}
                        />
                      </div>
                      {lines.length > 1 && (
                        <button
                          onClick={() => setLines(lines.filter((l) => l.key !== line.key))}
                          className="p-2 rounded-lg text-rose-500 hover:bg-rose-50 transition"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                    {p && (
                      <div className="grid grid-cols-3 gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setLines(
                              lines.map((l) => (l.key === line.key ? { ...l, mode: 'pack' } : l)),
                            )
                          }
                          className={`rounded-lg border px-2 py-2 text-xs font-medium transition ${
                            line.mode === 'pack'
                              ? 'border-teal-500 bg-teal-50 text-teal-700'
                              : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                          }`}
                        >
                          {t('fullPack')}
                          <span className="block text-[10px]" dir="ltr">
                            {fmtMoney(
                              lang,
                              (line.tier === 'warehouse' ? p.warehouse_price : p.regular_price) *
                                p.units_per_pack,
                            )}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setLines(
                              lines.map((l) => (l.key === line.key ? { ...l, mode: 'unit' } : l)),
                            )
                          }
                          className={`rounded-lg border px-2 py-2 text-xs font-medium transition ${
                            line.mode === 'unit'
                              ? 'border-teal-500 bg-teal-50 text-teal-700'
                              : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                          }`}
                        >
                          {t('singleUnit')}
                          <span className="block text-[10px]" dir="ltr">
                            {fmtMoney(
                              lang,
                              line.tier === 'warehouse' ? p.warehouse_price : p.regular_price,
                            )}
                          </span>
                        </button>
                        <select
                          className={`${inputClass} !px-2 !py-2 text-xs`}
                          value={line.tier}
                          onChange={(e) =>
                            setLines(
                              lines.map((l) =>
                                l.key === line.key
                                  ? { ...l, tier: e.target.value as PriceTier }
                                  : l,
                              ),
                            )
                          }
                        >
                          <option value="regular">{t('tierRegular')}</option>
                          <option value="warehouse">{t('tierWarehouse')}</option>
                        </select>
                      </div>
                    )}
                    <div className="grid grid-cols-2 gap-2 items-end">
                      <Field
                        label={`${t('quantity')} (${
                          line.mode === 'pack' ? t('packsCount') : t('unitsSold')
                        })`}
                      >
                        <input
                          className={inputClass}
                          type="number"
                          min="0"
                          value={line.qty}
                          onChange={(e) =>
                            setLines(
                              lines.map((l) =>
                                l.key === line.key ? { ...l, qty: e.target.value } : l,
                              ),
                            )
                          }
                        />
                      </Field>
                      <p className="text-sm font-medium text-slate-700 pb-2.5" dir="ltr">
                        {fmtMoney(lang, calc.subtotal)}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          <Field label={t('paymentType')}>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {(
                [
                  ['cash', t('cash')],
                  ['mobile_money', t('mobileMoney')],
                  ['credit', t('credit')],
                  ['partial', t('partial')],
                ] as [PaymentMethod, string][]
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setPaymentMethod(value)}
                  className={`rounded-lg border px-2 py-2.5 text-xs font-medium transition ${
                    paymentMethod === value
                      ? 'border-teal-500 bg-teal-50 text-teal-700'
                      : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </Field>
          {paymentMethod === 'partial' && (
            <div className="grid grid-cols-2 gap-4">
              <Field label={`${t('amountPaidNow')} (UGX)`}>
                <input
                  className={inputClass}
                  type="number"
                  min="0"
                  value={paidNow}
                  onChange={(e) => setPaidNow(e.target.value)}
                />
              </Field>
              <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 flex flex-col justify-center">
                <p className="text-xs text-amber-700">{t('remainingDebtLabel')}</p>
                <p className="font-bold text-amber-800" dir="ltr">
                  {fmtMoney(lang, remainingDebt)}
                </p>
              </div>
            </div>
          )}
          {paymentMethod === 'mobile_money' && (
            <Field label={t('momoReference')}>
              <input
                className={inputClass}
                dir="ltr"
                value={momoRef}
                onChange={(e) => setMomoRef(e.target.value)}
              />
            </Field>
          )}
          <Field label={t('discountPercent')}>
            <input
              className={inputClass}
              type="number"
              min="0"
              max="100"
              value={discountPercent}
              onChange={(e) => setDiscountPercent(e.target.value)}
            />
          </Field>
          <div className="rounded-xl bg-slate-50 p-4 space-y-1.5 text-sm">
            <div className="flex justify-between text-slate-600">
              <span>{t('subtotal')}</span>
              <span dir="ltr">{fmtMoney(lang, subtotal)}</span>
            </div>
            <div className="flex justify-between text-slate-600">
              <span>
                {t('discount')} ({discountPercent || 0}%)
              </span>
              <span dir="ltr">- {fmtMoney(lang, discount)}</span>
            </div>
            <div className="flex justify-between font-bold text-slate-900 text-base pt-1 border-t border-slate-200">
              <span>{t('total')}</span>
              <span dir="ltr">{fmtMoney(lang, total)}</span>
            </div>
            {paymentMethod === 'partial' && (
              <>
                <div className="flex justify-between text-emerald-700 font-medium">
                  <span>{t('paidNow')}</span>
                  <span dir="ltr">{fmtMoney(lang, paidNowNum)}</span>
                </div>
                <div className="flex justify-between text-amber-700 font-medium">
                  <span>{t('remainingDebtLabel')}</span>
                  <span dir="ltr">{fmtMoney(lang, remainingDebt)}</span>
                </div>
              </>
            )}
          </div>
          {creditLimitExceeded && customer && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-4 py-3 text-sm">
              {t('creditLimitWarning')} ({fmtMoney(lang, customer.credit_limit)})
            </div>
          )}
          {error && <ErrorBanner message={error} />}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setShowBuilder(false)}>
              {t('cancel')}
            </Button>
            <Button onClick={submit} disabled={busy}>
              {t('createInvoice')}
            </Button>
          </div>
        </div>
      </Modal>

      {printing && (
        <Modal
          open
          onClose={() => {
            setPrinting(null);
            setPrintingOfflineRef(null);
          }}
          title={`${t('invoice')} ${
            printingOfflineRef
              ? `OFF-${printingOfflineRef.slice(-6)}`
              : formatInvoiceNumber(printing.number)
          }`}
        >
          <div className="space-y-4">
            {printingOfflineRef && (
              <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-3 py-2 text-xs print:hidden">
                {t('savedOffline')}
              </div>
            )}
            <div className="flex items-center gap-2 print:hidden">
              <button
                type="button"
                onClick={() => setPrintMode('a4')}
                className={`flex-1 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                  printMode === 'a4'
                    ? 'border-teal-500 bg-teal-50 text-teal-700'
                    : 'border-slate-300 text-slate-600'
                }`}
              >
                {t('printA4')}
              </button>
              <button
                type="button"
                onClick={() => setPrintMode('thermal')}
                className={`flex-1 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                  printMode === 'thermal'
                    ? 'border-teal-500 bg-teal-50 text-teal-700'
                    : 'border-slate-300 text-slate-600'
                }`}
              >
                {t('printThermal')}
              </button>
            </div>
            <div className={`print-area ${printMode === 'thermal' ? 'print-thermal' : ''}`}>
              <div className="border-2 border-slate-800 rounded-md p-4 text-sm space-y-4 bg-white">
                <DocumentHeader
                  lang={lang}
                  settings={settings}
                  titleAr="فاتورة مبيعات"
                  titleEn="Sales Invoice"
                  docNumber={
                    printingOfflineRef
                      ? `OFF-${printingOfflineRef.slice(-6)}`
                      : formatInvoiceNumber(printing.number)
                  }
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <CustomerBox title={t('customerDetails')}>
                    <DocInfoRow label={t('customerName')} value={printing.customer_name} />
                    {printing.shop_name && (
                      <DocInfoRow label={t('shopName')} value={printing.shop_name} />
                    )}
                    {customerPhone(printing.customer_id) && (
                      <DocInfoRow
                        label={t('phone')}
                        value={<span dir="ltr">{customerPhone(printing.customer_id)}</span>}
                      />
                    )}
                  </CustomerBox>
                  <CustomerBox title={t('paymentMethod')}>
                    <DocInfoRow
                      label={t('paymentType')}
                      value={methodLabel(printing.payment_method)}
                    />
                    {printing.payment_reference && (
                      <DocInfoRow
                        label={t('reference')}
                        value={<span dir="ltr">{printing.payment_reference}</span>}
                      />
                    )}
                    <DocInfoRow label={t('date')} value={fmtDate(lang, printing.created_at)} />
                  </CustomerBox>
                </div>
                <ItemsTable
                  headers={[t('itemsSold'), t('quantity'), t('unitPrice'), t('total')]}
                >
                  {(printing.items ?? []).map((it, idx) => (
                    <tr key={idx}>
                      <td className="border border-slate-300 px-2 py-1.5">
                        <span className="font-medium text-slate-800 block">{it.product_name}</span>
                        {it.product_code != null && (
                          <span className="text-[10px] text-slate-400" dir="ltr">
                            #{it.product_code}
                          </span>
                        )}
                      </td>
                      <td className="border border-slate-300 px-2 py-1.5 text-center">
                        {it.packs > 0
                          ? `${fmtNumber(lang, it.packs)} ${t('packsCount')} (${fmtNumber(lang, it.total_units)} ${t('unitsSold')})`
                          : `${fmtNumber(lang, it.total_units)} ${t('unitsSold')}`}
                      </td>
                      <td
                        className="border border-slate-300 px-2 py-1.5 text-center"
                        dir="ltr"
                      >
                        {fmtMoney(lang, it.unit_price)}
                      </td>
                      <td
                        className="border border-slate-300 px-2 py-1.5 text-center font-semibold"
                        dir="ltr"
                      >
                        {fmtMoney(lang, it.line_subtotal)}
                      </td>
                    </tr>
                  ))}
                </ItemsTable>
                <TotalsBox>
                  <div className="flex justify-between text-xs text-slate-600">
                    <span>{t('subtotal')}</span>
                    <span dir="ltr">{fmtMoney(lang, printing.subtotal)}</span>
                  </div>
                  {printing.discount_amount > 0 && (
                    <div className="flex justify-between text-xs text-rose-600">
                      <span>
                        {t('discount')} ({printing.discount_percent}%)
                      </span>
                      <span dir="ltr">- {fmtMoney(lang, printing.discount_amount)}</span>
                    </div>
                  )}
                  <div className="flex justify-between font-bold text-slate-900 text-sm pt-1 border-t border-slate-200">
                    <span>{t('total')}</span>
                    <span dir="ltr">{fmtMoney(lang, printing.total)}</span>
                  </div>
                  <div className="flex justify-between text-xs text-emerald-700 font-medium">
                    <span>{t('paidNow')}</span>
                    <span dir="ltr">{fmtMoney(lang, printing.paid_amount)}</span>
                  </div>
                  {Math.max(printing.total - printing.paid_amount, 0) > 0 && (
                    <div className="flex justify-between text-xs text-amber-700 font-bold">
                      <span>{t('remainingDebt')}</span>
                      <span dir="ltr">
                        {fmtMoney(lang, Math.max(printing.total - printing.paid_amount, 0))}
                      </span>
                    </div>
                  )}
                </TotalsBox>
                <SignatureRow labels={[t('customerSignature'), t('authorizedSignature')]} />
                <DocumentFooter
                  lang={lang}
                  settings={settings}
                  dateISO={printing.created_at}
                  createdBy={printing.created_by}
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 print:hidden">
              <Button variant="secondary" onClick={() => setPrinting(null)}>
                {t('close')}
              </Button>
              <Button
                variant="secondary"
                onClick={() =>
                  openWhatsApp(customerPhone(printing.customer_id), invoiceText(printing))
                }
              >
                <MessageCircle className="w-4 h-4 text-emerald-600" />
                {t('sendWhatsApp')}
              </Button>
              <Button onClick={printArea}>
                <Printer className="w-4 h-4" />
                {t('printInvoice')}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {showCollect && (
        <CollectPaymentModal
          lang={lang}
          customers={customers}
          currentUser={currentUser}
          settings={settings}
          onClose={() => setShowCollect(false)}
          onCollected={() => {
            void reload();
          }}
          onOfflineQueued={onOfflineQueued}
        />
      )}
    </div>
  );
}

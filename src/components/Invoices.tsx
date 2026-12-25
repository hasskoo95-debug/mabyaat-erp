import { useMemo, useRef, useState } from 'react';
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
  AlertTriangle,
} from 'lucide-react';
import {
  Card,
  CardHeader,
  Field,
  inputClass,
  MoneyInput,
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
import {
  createInvoice,
  fetchInvoiceById,
  returnInvoiceItems,
  deleteInvoice,
} from '../lib/api';
import { downloadCsv, openWhatsApp, parseFormattedNumber, printElement, todayISO } from '../lib/helpers';
import type {
  AccountType,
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
  onDebtCollectedLocal?: (customerId: string, amount: number) => void;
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
  onDebtCollectedLocal,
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
  const [paidCash, setPaidCash] = useState('');
  const [paidMomo, setPaidMomo] = useState('');

  const [printing, setPrinting] = useState<Invoice | null>(null);
  const [printingOfflineRef, setPrintingOfflineRef] = useState<string | null>(null);
  const [printMode, setPrintMode] = useState<'a4' | 'thermal'>('a4');
  const [showCollect, setShowCollect] = useState(false);
  const invoicePrintRef = useRef<HTMLDivElement>(null);

  // Partial / item-level return state
  const [returnInv, setReturnInv] = useState<Invoice | null>(null);
  const [returnQtys, setReturnQtys] = useState<Record<string, string>>({});
  const [refundMethod, setRefundMethod] = useState<AccountType>('cash');
  const [returnNote, setReturnNote] = useState('');
  const [returnError, setReturnError] = useState('');
  const [returnBusy, setReturnBusy] = useState(false);

  const customer = customers.find((c) => c.id === customerId) ?? null;

  const lineCalc = (line: Line) => {
    const p = products.find((x) => x.id === line.product_id);
    if (!p) return { qtyUnits: 0, unitPrice: 0, subtotal: 0, stock: 0, name: '' };
    const n = Math.max(0, Math.floor(parseFormattedNumber(line.qty)));
    const qtyUnits = line.mode === 'pack' ? n * p.units_per_pack : n;
    const unitPrice = line.tier === 'warehouse' ? p.warehouse_price : p.regular_price;
    return { qtyUnits, unitPrice, subtotal: qtyUnits * unitPrice, stock: p.stock_units, name: p.name };
  };

  // Aggregate requested units per product to block negative stock even if the same product appears twice
  const requestedByProduct = useMemo(() => {
    const map = new Map<string, number>();
    for (const l of lines) {
      if (!l.product_id) continue;
      const units = lineCalc(l).qtyUnits;
      map.set(l.product_id, (map.get(l.product_id) ?? 0) + units);
    }
    return map;
  }, [lines, products]);

  const stockViolations = useMemo(() => {
    const list: { name: string; requested: number; available: number }[] = [];
    for (const [pid, req] of requestedByProduct.entries()) {
      const p = products.find((x) => x.id === pid);
      if (p && req > p.stock_units) {
        list.push({ name: p.name, requested: req, available: p.stock_units });
      }
    }
    return list;
  }, [requestedByProduct, products]);

  const subtotal = lines.reduce((s, l) => s + lineCalc(l).subtotal, 0);
  const discount = Math.round(
    (subtotal * Math.min(100, Math.max(0, parseFormattedNumber(discountPercent)))) / 100,
  );
  const total = subtotal - discount;

  const paidCashNum = Math.max(0, parseFormattedNumber(paidCash));
  const paidMomoNum = Math.max(0, parseFormattedNumber(paidMomo));
  const totalPaidPartial = paidCashNum + paidMomoNum;
  const remainingDebt =
    paymentMethod === 'credit'
      ? total
      : paymentMethod === 'partial'
        ? Math.max(0, total - totalPaidPartial)
        : 0;
  const partialInvalid = paymentMethod === 'partial' && totalPaidPartial > total;

  const creditLimitExceeded =
    !!customer &&
    remainingDebt > 0 &&
    customer.credit_limit > 0 &&
    customer.unpaid_debt + remainingDebt > customer.credit_limit;

  const resetBuilder = () => {
    lineKey = 1;
    setCustomerId('');
    setLines([{ key: 1, product_id: '', mode: 'unit', tier: 'regular', qty: '1' }]);
    setPaymentMethod('cash');
    setMomoRef('');
    setDiscountPercent('0');
    setPaidCash('');
    setPaidMomo('');
  };

  const openBuilder = () => {
    resetBuilder();
    setError('');
    setShowBuilder(true);
  };

  const customerPhone = (id: string) => customers.find((c) => c.id === id)?.phone ?? '';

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

  const submit = async () => {
    setError('');
    if (!customerId) {
      setError(t('selectCustomerFirst'));
      return;
    }
    const items = lines
      .filter((l) => l.product_id && Math.floor(parseFormattedNumber(l.qty)) > 0)
      .map((l) => {
        const c = lineCalc(l);
        return {
          product_id: l.product_id,
          packs: l.mode === 'pack' ? Math.floor(parseFormattedNumber(l.qty)) : 0,
          units: l.mode === 'unit' ? Math.floor(parseFormattedNumber(l.qty)) : 0,
          unit_price: c.unitPrice,
          tier: l.tier,
        };
      });
    if (items.length === 0) {
      setError(t('emptyCart'));
      return;
    }
    if (stockViolations.length > 0) {
      const v = stockViolations[0];
      setError(`${t('insufficientStockWarning')}: ${v.name} (${t('available')}: ${v.available})`);
      return;
    }
    if (partialInvalid) {
      setError(t('mixedInvalid'));
      return;
    }

    const finalPaidCash =
      paymentMethod === 'cash'
        ? total
        : paymentMethod === 'partial'
          ? paidCashNum
          : 0;
    const finalPaidMomo =
      paymentMethod === 'mobile_money'
        ? total
        : paymentMethod === 'partial'
          ? paidMomoNum
          : 0;
    const finalPaidAmount = finalPaidCash + finalPaidMomo;

    setBusy(true);
    try {
      const res = await createInvoice({
        customer_id: customerId,
        payment_method: paymentMethod,
        discount_percent: Math.min(100, Math.max(0, parseFormattedNumber(discountPercent))),
        payment_reference: momoRef.trim(),
        items,
        paid_amount: finalPaidAmount,
        paid_cash: paymentMethod === 'partial' ? paidCashNum : undefined,
        paid_momo: paymentMethod === 'partial' ? paidMomoNum : undefined,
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
            paid_amount: finalPaidAmount,
            paid_cash: finalPaidCash,
            paid_momo: finalPaidMomo,
            created_by: currentUser.username,
            returned_at: null,
            created_at: new Date().toISOString(),
            items: lines
              .filter((l) => l.product_id && Math.floor(Number(l.qty) || 0) > 0)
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
                  returned_units: 0,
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
      }
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    } finally {
      setBusy(false);
    }
  };

  const openReturnModal = (inv: Invoice) => {
    setReturnInv(inv);
    const map: Record<string, string> = {};
    for (const it of inv.items ?? []) {
      if (it.id) map[it.id] = '0';
    }
    setReturnQtys(map);
    setRefundMethod(getMomoPart(inv) > getCashPart(inv) ? 'mobile_money' : 'cash');
    setReturnNote('');
    setReturnError('');
  };

  const submitReturn = async () => {
    if (!returnInv) return;
    setReturnError('');
    const items = (returnInv.items ?? [])
      .filter((it) => it.id)
      .map((it) => ({
        invoice_item_id: it.id!,
        return_units: Math.max(0, Math.floor(Number(returnQtys[it.id!] || 0))),
        max: Math.max(0, it.total_units - (it.returned_units ?? 0)),
        name: it.product_name,
      }))
      .filter((x) => x.return_units > 0);

    if (items.length === 0) {
      setReturnError(t('emptyCart'));
      return;
    }
    const over = items.find((x) => x.return_units > x.max);
    if (over) {
      setReturnError(`${t('returnableQty')}: ${over.name} (${over.max})`);
      return;
    }
    setReturnBusy(true);
    try {
      await returnInvoiceItems({
        caller: currentUser.username,
        invoice_id: returnInv.id,
        items: items.map(({ invoice_item_id, return_units }) => ({
          invoice_item_id,
          return_units,
        })),
        refund_method: refundMethod,
        note: returnNote.trim(),
      });
      setReturnInv(null);
      await reload();
    } catch (e) {
      setReturnError(friendlyError((e as Error).message, lang));
    } finally {
      setReturnBusy(false);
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

  const invoiceText = (inv: Invoice) => {
    const cPart = getCashPart(inv);
    const mPart = getMomoPart(inv);
    const rem = Math.max(inv.total - (cPart + mPart), 0);
    return [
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
      ...(cPart > 0 ? [`${t('paidCashNow')}: ${fmtMoney(lang, cPart)}`] : []),
      ...(mPart > 0 ? [`${t('paidMomoNow')}: ${fmtMoney(lang, mPart)}`] : []),
      `${t('remainingDebt')}: ${fmtMoney(lang, rem)}`,
      `${t('paymentMethod')}: ${methodLabel(inv.payment_method)}`,
      `${t('createdBy')}: ${inv.created_by}`,
    ].join('\n');
  };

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
        t('paidCashNow'),
        t('paidMomoNow'),
        t('remainingDebtLabel'),
        t('createdBy'),
        t('status'),
      ],
      invoices.map((inv) => {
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
          inv.created_by,
          inv.returned_at ? t('returned') : '',
        ];
      }),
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
                  <th className="text-start px-4 py-3 font-medium">{t('total')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('paidNow')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('remainingDebtLabel')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('createdBy')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {filteredInvoices.map((inv) => {
                  const cPart = getCashPart(inv);
                  const mPart = getMomoPart(inv);
                  const paidSum = cPart + mPart;
                  const rem = Math.max(inv.total - paidSum, 0);
                  const hasPartialReturn = (inv.items ?? []).some(
                    (it) => (it.returned_units ?? 0) > 0,
                  );
                  return (
                    <tr
                      key={inv.id}
                      className={`border-b border-slate-50 hover:bg-slate-50/60 transition ${
                        inv.returned_at ? 'opacity-60' : ''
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
                        {inv.returned_at ? (
                          <span className="ms-1 rounded-full bg-rose-50 text-rose-700 px-2 py-0.5 text-xs">
                            {t('returned')}
                          </span>
                        ) : (
                          hasPartialReturn && (
                            <span className="ms-1 rounded-full bg-amber-50 text-amber-700 px-2 py-0.5 text-xs">
                              {t('saleReturn')}
                            </span>
                          )
                        )}
                      </td>
                      <td className="px-4 py-3.5 font-bold text-slate-900 whitespace-nowrap" dir="ltr">
                        {fmtMoney(lang, inv.total)}
                      </td>
                      <td className="px-4 py-3.5 whitespace-nowrap text-xs">
                        {cPart > 0 && (
                          <span className="block text-emerald-700 font-medium" dir="ltr">
                            {t('cash')}: {fmtMoney(lang, cPart)}
                          </span>
                        )}
                        {mPart > 0 && (
                          <span className="block text-sky-700 font-medium" dir="ltr">
                            {t('mobileMoney')}: {fmtMoney(lang, mPart)}
                          </span>
                        )}
                        {paidSum === 0 && <span className="text-slate-400">—</span>}
                      </td>
                      <td
                        className={`px-4 py-3.5 font-semibold whitespace-nowrap ${
                          rem > 0 ? 'text-amber-700' : 'text-slate-400'
                        }`}
                        dir="ltr"
                      >
                        {rem > 0 ? fmtMoney(lang, rem) : '0'}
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
                              onClick={() => openReturnModal(inv)}
                              className="p-2 rounded-lg text-amber-600 hover:bg-amber-50 transition"
                              title={t('partialReturnTitle')}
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
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* New Invoice Modal */}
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
                const totalReqForProduct = line.product_id
                  ? requestedByProduct.get(line.product_id) ?? 0
                  : 0;
                const overStock = !!p && totalReqForProduct > p.stock_units;
                return (
                  <div
                    key={line.key}
                    className={`rounded-xl border p-3 space-y-3 ${
                      overStock ? 'border-rose-400 bg-rose-50/40' : 'border-slate-200'
                    }`}
                  >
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
                    {overStock && p && (
                      <div className="flex items-center gap-1.5 text-xs font-medium text-rose-700">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          {t('insufficientStockWarning')} ({t('available')}:{' '}
                          {fmtNumber(lang, p.stock_units)})
                        </span>
                      </div>
                    )}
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
            <div className="space-y-3 rounded-xl border border-teal-100 bg-teal-50/40 p-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label={`${t('paidCashNow')} (UGX)`}>
                  <MoneyInput value={paidCash} onChange={setPaidCash} />
                </Field>
                <Field label={`${t('paidMomoNow')} (UGX)`}>
                  <MoneyInput value={paidMomo} onChange={setPaidMomo} />
                </Field>
              </div>
              {paidMomoNum > 0 && (
                <Field label={t('momoReference')}>
                  <input
                    className={inputClass}
                    dir="ltr"
                    value={momoRef}
                    onChange={(e) => setMomoRef(e.target.value)}
                  />
                </Field>
              )}
              <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 flex items-center justify-between text-sm">
                <span className="text-amber-800">{t('remainingDebtLabel')}</span>
                <strong className="text-amber-900" dir="ltr">
                  {fmtMoney(lang, remainingDebt)}
                </strong>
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
                  <span>{t('paidCashNow')}</span>
                  <span dir="ltr">{fmtMoney(lang, paidCashNum)}</span>
                </div>
                <div className="flex justify-between text-sky-700 font-medium">
                  <span>{t('paidMomoNow')}</span>
                  <span dir="ltr">{fmtMoney(lang, paidMomoNum)}</span>
                </div>
                <div className="flex justify-between text-amber-700 font-bold">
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
            <Button onClick={submit} disabled={busy || stockViolations.length > 0}>
              {t('createInvoice')}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Partial / Item-Level Sales Return Modal */}
      {returnInv && (
        <Modal
          open
          onClose={() => setReturnInv(null)}
          title={`${t('partialReturnTitle')} — ${formatInvoiceNumber(returnInv.number)}`}
        >
          <div className="space-y-4">
            <div className="space-y-2.5">
              {(returnInv.items ?? []).map((it) => {
                if (!it.id) return null;
                const avail = Math.max(0, it.total_units - (it.returned_units ?? 0));
                return (
                  <div
                    key={it.id}
                    className="rounded-xl border border-slate-200 p-3 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-slate-800 text-sm truncate">
                        {it.product_name}
                      </p>
                      <p className="text-xs text-slate-500">
                        {t('returnableQty')}: <strong dir="ltr">{avail}</strong> /{' '}
                        <span dir="ltr">{it.total_units}</span> ·{' '}
                        <span dir="ltr">{fmtMoney(lang, it.unit_price)}</span>
                      </p>
                    </div>
                    <input
                      className={`${inputClass} w-24 text-center`}
                      type="number"
                      min="0"
                      max={avail}
                      disabled={avail === 0}
                      value={returnQtys[it.id] ?? '0'}
                      onChange={(e) =>
                        setReturnQtys({ ...returnQtys, [it.id!]: e.target.value })
                      }
                    />
                  </div>
                );
              })}
            </div>

            <Field label={t('refundMethod')}>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setRefundMethod('cash')}
                  className={`rounded-lg border px-3 py-2 text-sm font-medium transition ${
                    refundMethod === 'cash'
                      ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                      : 'border-slate-300 text-slate-600'
                  }`}
                >
                  {t('cash')}
                </button>
                <button
                  type="button"
                  onClick={() => setRefundMethod('mobile_money')}
                  className={`rounded-lg border px-3 py-2 text-sm font-medium transition ${
                    refundMethod === 'mobile_money'
                      ? 'border-sky-500 bg-sky-50 text-sky-700'
                      : 'border-slate-300 text-slate-600'
                  }`}
                >
                  {t('mobileMoney')}
                </button>
              </div>
            </Field>

            <Field label={t('returnNote')}>
              <input
                className={inputClass}
                value={returnNote}
                onChange={(e) => setReturnNote(e.target.value)}
              />
            </Field>

            {returnError && <ErrorBanner message={returnError} />}

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" onClick={() => setReturnInv(null)}>
                {t('cancel')}
              </Button>
              <Button variant="danger" onClick={submitReturn} disabled={returnBusy}>
                <Undo2 className="w-4 h-4" />
                {t('confirmReturn')}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Print Invoice Modal */}
      {printing && (
        <Modal
          open
          size="lg"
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
            <div className="sticky top-0 z-10 bg-white/95 flex flex-wrap items-center justify-between gap-2 py-2 border-b border-slate-100 print:hidden">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPrintMode('a4')}
                  className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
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
                  className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                    printMode === 'thermal'
                      ? 'border-teal-500 bg-teal-50 text-teal-700'
                      : 'border-slate-300 text-slate-600'
                  }`}
                >
                  {t('printThermal')}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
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
                <Button onClick={() => printElement(invoicePrintRef.current, printMode)}>
                  <Printer className="w-4 h-4" />
                  {t('printInvoice')}
                </Button>
              </div>
            </div>
            <div
              ref={invoicePrintRef}
              className={`print-area ${printMode === 'thermal' ? 'print-thermal' : ''}`}
            >
              <div className="border-2 border-slate-900 rounded-md p-4 text-sm space-y-4 bg-white">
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
                      <td className="border border-slate-900 px-2 py-1.5">
                        <span className="font-medium text-slate-900 block">{it.product_name}</span>
                        {it.product_code != null && (
                          <span className="text-[10px] text-slate-600" dir="ltr">
                            #{it.product_code}
                          </span>
                        )}
                      </td>
                      <td className="border border-slate-900 px-2 py-1.5 text-center">
                        {it.packs > 0
                          ? `${fmtNumber(lang, it.packs)} ${t('packsCount')} (${fmtNumber(lang, it.total_units)} ${t('unitsSold')})`
                          : `${fmtNumber(lang, it.total_units)} ${t('unitsSold')}`}
                      </td>
                      <td
                        className="border border-slate-900 px-2 py-1.5 text-center"
                        dir="ltr"
                      >
                        {fmtMoney(lang, it.unit_price)}
                      </td>
                      <td
                        className="border border-slate-900 px-2 py-1.5 text-center font-semibold"
                        dir="ltr"
                      >
                        {fmtMoney(lang, it.line_subtotal)}
                      </td>
                    </tr>
                  ))}
                </ItemsTable>
                <TotalsBox>
                  <div className="flex justify-between text-xs text-slate-700">
                    <span>{t('subtotal')}</span>
                    <span dir="ltr">{fmtMoney(lang, printing.subtotal)}</span>
                  </div>
                  {printing.discount_amount > 0 && (
                    <div className="flex justify-between text-xs text-slate-900">
                      <span>
                        {t('discount')} ({printing.discount_percent}%)
                      </span>
                      <span dir="ltr">- {fmtMoney(lang, printing.discount_amount)}</span>
                    </div>
                  )}
                  <div className="flex justify-between font-bold text-slate-900 text-sm pt-1 border-t border-slate-900">
                    <span>{t('total')}</span>
                    <span dir="ltr">{fmtMoney(lang, printing.total)}</span>
                  </div>
                  {getCashPart(printing) > 0 && (
                    <div className="flex justify-between text-xs font-medium text-slate-900">
                      <span>{t('paidCashNow')}</span>
                      <span dir="ltr">{fmtMoney(lang, getCashPart(printing))}</span>
                    </div>
                  )}
                  {getMomoPart(printing) > 0 && (
                    <div className="flex justify-between text-xs font-medium text-slate-900">
                      <span>{t('paidMomoNow')}</span>
                      <span dir="ltr">{fmtMoney(lang, getMomoPart(printing))}</span>
                    </div>
                  )}
                  {Math.max(printing.total - (getCashPart(printing) + getMomoPart(printing)), 0) > 0 && (
                    <div className="flex justify-between text-xs font-bold text-slate-900">
                      <span>{t('remainingDebt')}</span>
                      <span dir="ltr">
                        {fmtMoney(
                          lang,
                          Math.max(
                            printing.total - (getCashPart(printing) + getMomoPart(printing)),
                            0,
                          ),
                        )}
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
          onCollected={(rec, cust) => {
            onDebtCollectedLocal?.(cust.id, rec.amount);
            void reload();
          }}
          onOfflineQueued={onOfflineQueued}
        />
      )}
    </div>
  );
}

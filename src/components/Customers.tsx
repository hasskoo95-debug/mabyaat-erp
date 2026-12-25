import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Users as UsersIcon,
  Plus,
  Trash2,
  UserCircle,
  Phone,
  HandCoins,
  History,
  Pencil,
  Printer,
  MessageCircle,
  FileSpreadsheet,
  FileText,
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
import { t as T, fmtMoney, fmtDate } from '../lib/i18n';
import { friendlyError } from '../lib/supabase';
import { insertCustomer, updateCustomer, deleteCustomer } from '../lib/api';
import { downloadCsv, openWhatsApp, parseFormattedNumber, printElement, todayISO } from '../lib/helpers';
import type {
  AppUser,
  CollectionReceipt,
  CompanySettings,
  Customer,
  Invoice,
  Lang,
} from '../lib/types';
import { formatInvoiceNumber, formatReceiptNumber } from '../lib/types';

interface Props {
  lang: Lang;
  customers: Customer[];
  invoices: Invoice[];
  receipts: CollectionReceipt[];
  currentUser: AppUser;
  settings: CompanySettings | null;
  reload: () => Promise<void>;
  onOfflineQueued?: () => void;
  onDebtCollectedLocal?: (customerId: string, amount: number) => void;
}

interface HistoryEntry {
  kind: 'invoice' | 'receipt';
  id: string;
  date: string;
}

export default function Customers({
  lang,
  customers,
  invoices,
  receipts,
  currentUser,
  settings,
  reload,
  onOfflineQueued,
  onDebtCollectedLocal,
}: Props) {
  const t = (k: Parameters<typeof T>[1]) => T(lang, k);
  const isAdmin = currentUser.role === 'admin';

  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState({ shop_name: '', name: '', phone: '', credit_limit: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collectForId, setCollectForId] = useState<string | null>(null);
  const [showStatement, setShowStatement] = useState(false);
  const statementPrintRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (selectedId && !customers.some((c) => c.id === selectedId)) {
      setSelectedId(null);
    }
  }, [customers, selectedId]);

  const selected = customers.find((c) => c.id === selectedId) ?? null;

  const q = search.trim().toLowerCase();
  const filteredCustomers = q
    ? customers.filter(
        (c) =>
          c.shop_name.toLowerCase().includes(q) ||
          c.name.toLowerCase().includes(q) ||
          c.phone.toLowerCase().includes(q),
      )
    : customers;

  const history: HistoryEntry[] = selected
    ? [
        ...invoices
          .filter((inv) => inv.customer_id === selected.id)
          .map((inv) => ({ kind: 'invoice' as const, id: inv.id, date: inv.created_at })),
        ...receipts
          .filter((r) => r.customer_id === selected.id)
          .map((r) => ({ kind: 'receipt' as const, id: r.id, date: r.created_at })),
      ].sort((a, b) => (a.date < b.date ? 1 : -1))
    : [];

  // Chronological statement rows with running debt balance
  const statementRows = useMemo(() => {
    if (!selected) return [];
    const items: {
      date: string;
      ref: string;
      description: string;
      debit: number;
      credit: number;
    }[] = [];

    for (const inv of invoices) {
      if (inv.customer_id !== selected.id || inv.returned_at) continue;
      const paid =
        inv.payment_method === 'credit'
          ? 0
          : inv.payment_method === 'partial'
            ? inv.paid_amount
            : inv.total;
      items.push({
        date: inv.created_at,
        ref: formatInvoiceNumber(inv.number),
        description:
          inv.payment_method === 'cash'
            ? `${t('invoice')} (${t('cash')})`
            : inv.payment_method === 'mobile_money'
              ? `${t('invoice')} (${t('mobileMoney')})`
              : inv.payment_method === 'partial'
                ? `${t('invoice')} (${t('partial')})`
                : `${t('invoice')} (${t('credit')})`,
        debit: inv.total,
        credit: paid,
      });
    }

    for (const rec of receipts) {
      if (rec.customer_id !== selected.id) continue;
      items.push({
        date: rec.created_at,
        ref: formatReceiptNumber(rec.number),
        description: `${t('collectionReceipt')} (${
          rec.method === 'cash' ? t('cash') : t('mobileMoney')
        })${rec.note ? ` — ${rec.note}` : ''}`,
        debit: 0,
        credit: rec.amount,
      });
    }

    items.sort((a, b) => (a.date < b.date ? -1 : 1));
    let balance = 0;
    return items.map((row) => {
      balance += row.debit - row.credit;
      return { ...row, balance };
    });
  }, [selected, invoices, receipts, lang]);

  const openAdd = () => {
    setEditingId(null);
    setForm({ shop_name: '', name: '', phone: '', credit_limit: '' });
    setError('');
    setShowForm(true);
  };

  const openEdit = (c: Customer) => {
    setEditingId(c.id);
    setForm({
      shop_name: c.shop_name,
      name: c.name,
      phone: c.phone,
      credit_limit: String(c.credit_limit),
    });
    setError('');
    setShowForm(true);
  };

  const save = async () => {
    setError('');
    if (!form.name.trim()) {
      setError(t('required'));
      return;
    }
    const values = {
      shop_name: form.shop_name.trim(),
      name: form.name.trim(),
      phone: form.phone.trim(),
      credit_limit: Math.max(0, parseFormattedNumber(form.credit_limit)),
    };
    setBusy(true);
    try {
      if (editingId) {
        await updateCustomer(editingId, values);
      } else {
        await insertCustomer(values);
      }
      setShowForm(false);
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (c: Customer) => {
    if (!confirm(`${t('confirmDelete')} (${c.name})`)) return;
    setError('');
    try {
      await deleteCustomer(c.id);
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    }
  };

  const methodBadgeLabel = (method: Invoice['payment_method']) =>
    method === 'cash'
      ? t('cash')
      : method === 'mobile_money'
        ? t('mobileMoney')
        : method === 'partial'
          ? t('partial')
          : t('credit');

  const exportCsv = () => {
    downloadCsv(
      `customers-${todayISO()}.csv`,
      [
        t('shopName'),
        t('customerName'),
        t('phone'),
        t('creditLimit'),
        t('totalPurchases'),
        t('totalOwed'),
      ],
      customers.map((c) => [
        c.shop_name,
        c.name,
        c.phone,
        c.credit_limit,
        c.total_purchases,
        c.unpaid_debt,
      ]),
    );
  };

  const exportStatementCsv = () => {
    if (!selected) return;
    downloadCsv(
      `statement-${selected.name.replace(/\s+/g, '_')}-${todayISO()}.csv`,
      [t('date'), t('reference'), t('description'), t('debitCol'), t('creditCol'), t('balance')],
      statementRows.map((r) => [
        fmtDate(lang, r.date),
        r.ref,
        r.description,
        r.debit,
        r.credit,
        r.balance,
      ]),
    );
  };

  const shareStatementWhatsApp = () => {
    if (!selected) return;
    const msg = [
      `${t('appName')} — ${t('customerStatement')}`,
      `${t('customerName')}: ${selected.name}${selected.shop_name ? ` (${selected.shop_name})` : ''}`,
      `${t('totalPurchases')}: ${fmtMoney(lang, selected.total_purchases)}`,
      `${t('totalOwed')}: ${fmtMoney(lang, selected.unpaid_debt)}`,
      `${t('date')}: ${fmtDate(lang, new Date().toISOString())}`,
    ].join('\n');
    openWhatsApp(selected.phone, msg);
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6 items-start">
        <Card className={`lg:col-span-2 ${selected ? 'hidden lg:block' : ''}`}>
          <CardHeader
            title={t('customerList')}
            icon={<UsersIcon className="w-5 h-5 text-teal-600" />}
            action={
              <div className="flex items-center gap-2">
                <Button variant="secondary" onClick={exportCsv}>
                  <FileSpreadsheet className="w-4 h-4" />
                  <span className="hidden sm:inline">{t('exportCsv')}</span>
                </Button>
                <Button onClick={openAdd}>
                  <Plus className="w-4 h-4" />
                  <span className="hidden sm:inline">{t('addCustomer')}</span>
                </Button>
              </div>
            }
          />
          {error && (
            <div className="px-5 pt-4">
              <ErrorBanner message={error} />
            </div>
          )}
          {customers.length > 0 && (
            <div className="px-5 pt-4">
              <SearchInput
                value={search}
                onChange={setSearch}
                placeholder={t('searchPlaceholderCustomers')}
              />
            </div>
          )}
          {customers.length === 0 ? (
            <EmptyState icon={<UsersIcon className="w-10 h-10" />} text={t('noCustomers')} />
          ) : filteredCustomers.length === 0 ? (
            <EmptyState icon={<UsersIcon className="w-10 h-10" />} text={t('noResults')} />
          ) : (
            <ul className="divide-y divide-slate-50">
              {filteredCustomers.map((c) => (
                <li key={c.id} className="flex items-stretch">
                  <button
                    onClick={() => setSelectedId(c.id)}
                    className={`flex-1 text-start px-5 py-4 flex items-center justify-between gap-3 hover:bg-slate-50 transition ${
                      selectedId === c.id ? 'bg-teal-50/60' : ''
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <UserCircle className="w-9 h-9 text-slate-300 shrink-0" />
                      <div className="min-w-0">
                        {c.shop_name && (
                          <p className="font-medium text-slate-800 truncate">{c.shop_name}</p>
                        )}
                        <p className="text-xs text-slate-500 truncate">{c.name}</p>
                        {c.phone && (
                          <p className="text-xs text-slate-400 flex items-center gap-1" dir="ltr">
                            <Phone className="w-3 h-3" />
                            {c.phone}
                          </p>
                        )}
                      </div>
                    </div>
                    {c.unpaid_debt > 0 && (
                      <span className="rounded-full bg-rose-50 text-rose-700 px-2.5 py-1 text-xs font-medium shrink-0">
                        {fmtMoney(lang, c.unpaid_debt)}
                      </span>
                    )}
                  </button>
                  <div className="flex items-center gap-1 px-3">
                    <button
                      onClick={() => openEdit(c)}
                      className="p-2 rounded-lg text-slate-400 hover:bg-slate-100 transition"
                      aria-label={t('editCustomer')}
                    >
                      <Pencil className="w-4 h-4" />
                    </button>
                    {isAdmin && (
                      <button
                        onClick={() => remove(c)}
                        className="p-2 rounded-lg text-rose-500 hover:bg-rose-50 transition"
                        aria-label={t('deleteCustomer')}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card className={`lg:col-span-3 ${!selected ? 'hidden lg:block' : ''}`}>
          {!selected ? (
            <div className="p-5 space-y-5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="rounded-2xl border border-teal-100 bg-teal-50/60 p-4 flex items-center gap-3">
                  <div className="w-11 h-11 rounded-xl bg-teal-600 text-white flex items-center justify-center shrink-0">
                    <UsersIcon className="w-5 h-5" />
                  </div>
                  <div>
                    <p className="text-xs text-slate-600">{t('totalCustomers')}</p>
                    <p className="text-2xl font-bold text-slate-900" dir="ltr">
                      {customers.length}
                    </p>
                  </div>
                </div>
                <div className="rounded-2xl border border-rose-100 bg-rose-50/60 p-4 flex items-center gap-3">
                  <div className="w-11 h-11 rounded-xl bg-rose-600 text-white flex items-center justify-center shrink-0">
                    <HandCoins className="w-5 h-5" />
                  </div>
                  <div>
                    <p className="text-xs text-slate-600">{t('totalDebt')}</p>
                    <p className="text-xl font-bold text-rose-700 whitespace-nowrap" dir="ltr">
                      {fmtMoney(
                        lang,
                        customers.reduce((s, c) => s + Number(c.unpaid_debt || 0), 0),
                      )}
                    </p>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="rounded-2xl border border-slate-200 p-4 space-y-2.5">
                  <h4 className="text-sm font-bold text-slate-800">{t('topCustomersByPurchases')}</h4>
                  {[...customers]
                    .sort((a, b) => Number(b.total_purchases) - Number(a.total_purchases))
                    .slice(0, 3)
                    .map((c, idx) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setSelectedId(c.id)}
                        className="w-full text-start flex items-center justify-between gap-2 rounded-xl bg-slate-50 hover:bg-teal-50 px-3 py-2 transition"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <span className="w-5 h-5 rounded-full bg-teal-600 text-white text-[11px] font-bold flex items-center justify-center shrink-0">
                            {idx + 1}
                          </span>
                          <span className="text-xs sm:text-sm font-medium text-slate-800 truncate">
                            {c.shop_name || c.name}
                          </span>
                        </span>
                        <span className="text-xs font-bold text-teal-700 whitespace-nowrap" dir="ltr">
                          {fmtMoney(lang, c.total_purchases)}
                        </span>
                      </button>
                    ))}
                  {customers.length === 0 && (
                    <p className="text-xs text-slate-400">{t('noCustomers')}</p>
                  )}
                </div>

                <div className="rounded-2xl border border-slate-200 p-4 space-y-2.5">
                  <h4 className="text-sm font-bold text-slate-800">{t('topCustomersByDebt')}</h4>
                  {[...customers]
                    .filter((c) => Number(c.unpaid_debt) > 0)
                    .sort((a, b) => Number(b.unpaid_debt) - Number(a.unpaid_debt))
                    .slice(0, 3)
                    .map((c, idx) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setSelectedId(c.id)}
                        className="w-full text-start flex items-center justify-between gap-2 rounded-xl bg-slate-50 hover:bg-rose-50 px-3 py-2 transition"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <span className="w-5 h-5 rounded-full bg-rose-600 text-white text-[11px] font-bold flex items-center justify-center shrink-0">
                            {idx + 1}
                          </span>
                          <span className="text-xs sm:text-sm font-medium text-slate-800 truncate">
                            {c.shop_name || c.name}
                          </span>
                        </span>
                        <span className="text-xs font-bold text-rose-700 whitespace-nowrap" dir="ltr">
                          {fmtMoney(lang, c.unpaid_debt)}
                        </span>
                      </button>
                    ))}
                  {customers.every((c) => Number(c.unpaid_debt) <= 0) && (
                    <p className="text-xs text-emerald-700">{t('noDebtSelected')}</p>
                  )}
                </div>
              </div>

              <p className="text-center text-xs text-slate-400 pt-1">
                {t('customersSummaryHint')}
              </p>
            </div>
          ) : (
            <>
              <CardHeader
                title={`${t('customerDetails')} — ${selected.shop_name || selected.name}`}
                icon={<UserCircle className="w-5 h-5 text-teal-600" />}
                action={
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="secondary" onClick={() => setShowStatement(true)}>
                      <FileText className="w-4 h-4" />
                      {t('customerStatement')}
                    </Button>
                    {selected.unpaid_debt > 0 && (
                      <Button onClick={() => setCollectForId(selected.id)}>
                        <HandCoins className="w-4 h-4" />
                        {t('settleDebt')}
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      className="lg:hidden"
                      onClick={() => setSelectedId(null)}
                    >
                      {t('close')}
                    </Button>
                  </div>
                }
              />
              <div className="p-5 space-y-5">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                  <div className="rounded-xl bg-slate-50 p-4">
                    <p className="text-xs text-slate-500">{t('totalOwed')}</p>
                    <p
                      className={`text-lg font-bold ${
                        selected.unpaid_debt > 0 ? 'text-rose-600' : 'text-slate-800'
                      }`}
                    >
                      {fmtMoney(lang, selected.unpaid_debt)}
                    </p>
                  </div>
                  <div className="rounded-xl bg-slate-50 p-4">
                    <p className="text-xs text-slate-500">{t('creditLimit')}</p>
                    <p className="text-lg font-bold text-slate-800">
                      {selected.credit_limit > 0
                        ? fmtMoney(lang, selected.credit_limit)
                        : t('noLimit')}
                    </p>
                  </div>
                  <div className="rounded-xl bg-slate-50 p-4">
                    <p className="text-xs text-slate-500">{t('totalPurchases')}</p>
                    <p className="text-lg font-bold text-slate-800">
                      {fmtMoney(lang, selected.total_purchases)}
                    </p>
                  </div>
                  <div className="rounded-xl bg-slate-50 p-4">
                    <p className="text-xs text-slate-500">{t('phone')}</p>
                    <p className="text-lg font-bold text-slate-800" dir="ltr">
                      {selected.phone || '—'}
                    </p>
                  </div>
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-slate-700 mb-2 flex items-center gap-2">
                    <History className="w-4 h-4 text-teal-600" />
                    {t('history')}
                  </h3>
                  {history.length === 0 ? (
                    <p className="text-sm text-slate-400 py-3">{t('noPurchases')}</p>
                  ) : (
                    <ul className="space-y-2">
                      {history.map((h) => {
                        if (h.kind === 'invoice') {
                          const inv = invoices.find((i) => i.id === h.id);
                          if (!inv) return null;
                          return (
                            <li
                              key={h.id}
                              className="rounded-xl border border-slate-100 px-4 py-3 flex items-center justify-between gap-3"
                            >
                              <div>
                                <p className="text-sm font-bold text-slate-800" dir="ltr">
                                  {formatInvoiceNumber(inv.number)}
                                </p>
                                <p className="text-xs text-slate-400">
                                  {fmtDate(lang, inv.created_at)}
                                </p>
                              </div>
                              <div className="flex items-center gap-2">
                                <span
                                  className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                                    inv.payment_method === 'credit' ||
                                    inv.payment_method === 'partial'
                                      ? 'bg-amber-50 text-amber-700'
                                      : inv.payment_method === 'mobile_money'
                                        ? 'bg-sky-50 text-sky-700'
                                        : 'bg-emerald-50 text-emerald-700'
                                  }`}
                                >
                                  {methodBadgeLabel(inv.payment_method)}
                                </span>
                                {inv.returned_at && (
                                  <span className="rounded-full bg-slate-100 text-slate-500 px-2 py-0.5 text-xs">
                                    {t('returned')}
                                  </span>
                                )}
                                <span className="font-bold text-slate-900" dir="ltr">
                                  {fmtMoney(lang, inv.total)}
                                </span>
                              </div>
                            </li>
                          );
                        }
                        const rec = receipts.find((r) => r.id === h.id);
                        if (!rec) return null;
                        return (
                          <li
                            key={h.id}
                            className="rounded-xl border border-teal-100 bg-teal-50/50 px-4 py-3 flex items-center justify-between gap-3"
                          >
                            <div>
                              <p className="text-sm font-bold text-teal-800" dir="ltr">
                                {formatReceiptNumber(rec.number)}
                              </p>
                              <p className="text-xs text-slate-400">
                                {fmtDate(lang, rec.created_at)}
                              </p>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="rounded-full bg-teal-100 text-teal-700 px-2 py-0.5 text-xs font-medium">
                                {t('collectionReceipt')}
                              </span>
                              <span className="font-bold text-teal-700" dir="ltr">
                                {fmtMoney(lang, rec.amount)}
                              </span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
            </>
          )}
        </Card>
      </div>

      <Modal
        open={showForm}
        onClose={() => setShowForm(false)}
        title={editingId ? t('editCustomer') : t('addCustomer')}
      >
        <div className="space-y-4">
          <Field label={t('shopName')}>
            <input
              className={inputClass}
              value={form.shop_name}
              onChange={(e) => setForm({ ...form, shop_name: e.target.value })}
            />
          </Field>
          <Field label={t('customerName')}>
            <input
              className={inputClass}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label={t('phone')}>
              <input
                className={inputClass}
                dir="ltr"
                value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
              />
            </Field>
            <Field label={`${t('creditLimit')} (UGX)`}>
              <MoneyInput
                value={form.credit_limit}
                onChange={(v) => setForm({ ...form, credit_limit: v })}
              />
            </Field>
          </div>
          {error && <ErrorBanner message={error} />}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setShowForm(false)}>
              {t('cancel')}
            </Button>
            <Button onClick={save} disabled={busy}>
              {t('save')}
            </Button>
          </div>
        </div>
      </Modal>

      {collectForId && (
        <CollectPaymentModal
          lang={lang}
          customers={customers}
          currentUser={currentUser}
          settings={settings}
          initialCustomerId={collectForId}
          onClose={() => setCollectForId(null)}
          onCollected={(rec, cust) => {
            onDebtCollectedLocal?.(cust.id, rec.amount);
            void reload();
          }}
          onOfflineQueued={onOfflineQueued}
        />
      )}

      {showStatement && selected && (
        <Modal
          open
          size="lg"
          onClose={() => setShowStatement(false)}
          title={`${t('customerStatement')} — ${selected.shop_name || selected.name}`}
          toolbar={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button variant="secondary" onClick={() => setShowStatement(false)}>
                {t('close')}
              </Button>
              <Button variant="secondary" onClick={exportStatementCsv}>
                <FileSpreadsheet className="w-4 h-4" />
                {t('exportCsv')}
              </Button>
              <Button variant="secondary" onClick={shareStatementWhatsApp}>
                <MessageCircle className="w-4 h-4 text-emerald-600" />
                {t('sendWhatsApp')}
              </Button>
              <Button onClick={() => printElement(statementPrintRef.current, 'a4')}>
                <Printer className="w-4 h-4" />
                {t('printPdf')}
              </Button>
            </div>
          }
        >
          <div className="space-y-4">
            <div ref={statementPrintRef} className="print-area">
              <div className="border-2 border-slate-900 rounded-md p-3 sm:p-6 bg-white space-y-4">
                <DocumentHeader
                  lang={lang}
                  settings={settings}
                  titleAr="كشف حساب عميل"
                  titleEn="Customer Statement"
                  docNumber={todayISO()}
                />
                <CustomerBox title={t('customerDetails')}>
                  <DocInfoRow label={t('customerName')} value={selected.name} />
                  {selected.shop_name && (
                    <DocInfoRow label={t('shopName')} value={selected.shop_name} />
                  )}
                  {selected.phone && (
                    <DocInfoRow
                      label={t('phone')}
                      value={<span dir="ltr" className="whitespace-nowrap">{selected.phone}</span>}
                    />
                  )}
                </CustomerBox>
                <ItemsTable
                  headers={[
                    t('date'),
                    t('reference'),
                    t('debitCol'),
                    t('creditCol'),
                    t('balance'),
                  ]}
                >
                  {statementRows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="border border-slate-300 px-2 py-4 text-center text-slate-400"
                      >
                        {t('noPurchases')}
                      </td>
                    </tr>
                  ) : (
                    statementRows.map((row, idx) => (
                      <tr key={idx}>
                        <td className="border border-slate-300 px-2 py-1.5 whitespace-nowrap text-xs sm:text-sm">
                          {fmtDate(lang, row.date)}
                        </td>
                        <td className="border border-slate-300 px-2 py-1.5 text-center whitespace-nowrap text-xs sm:text-sm" dir="ltr">
                          {row.ref}
                        </td>
                        <td className="border border-slate-300 px-2 py-1.5 text-center whitespace-nowrap text-xs sm:text-sm" dir="ltr">
                          {row.debit > 0 ? fmtMoney(lang, row.debit) : '—'}
                        </td>
                        <td className="border border-slate-300 px-2 py-1.5 text-center whitespace-nowrap text-xs sm:text-sm" dir="ltr">
                          {row.credit > 0 ? fmtMoney(lang, row.credit) : '—'}
                        </td>
                        <td
                          className="border border-slate-300 px-2 py-1.5 text-center font-bold whitespace-nowrap text-xs sm:text-sm"
                          dir="ltr"
                        >
                          {fmtMoney(lang, row.balance)}
                        </td>
                      </tr>
                    ))
                  )}
                </ItemsTable>
                <TotalsBox>
                  <div className="flex justify-between gap-3 py-1 text-xs sm:text-sm">
                    <span className="text-slate-700">{t('totalPurchases')}</span>
                    <span className="font-bold whitespace-nowrap" dir="ltr">
                      {fmtMoney(lang, selected.total_purchases)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-3 py-1 text-sm border-t border-slate-300">
                    <span className="font-bold text-slate-900">{t('totalOwed')}</span>
                    <span className="font-bold text-rose-700 whitespace-nowrap" dir="ltr">
                      {fmtMoney(lang, selected.unpaid_debt)}
                    </span>
                  </div>
                </TotalsBox>
                <SignatureRow labels={[t('customerSignature'), t('authorizedSignature')]} />
                <DocumentFooter
                  lang={lang}
                  settings={settings}
                  dateISO={new Date().toISOString()}
                  createdBy={currentUser.username}
                />
              </div>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

import { useMemo, useRef, useState } from 'react';
import { HandCoins, Printer, MessageCircle, Search } from 'lucide-react';
import { Field, inputClass, MoneyInput, Button, Modal, ErrorBanner, Autocomplete } from './ui';
import { t as T, fmtMoney, fmtDate } from '../lib/i18n';
import { friendlyError } from '../lib/supabase';
import { settleDebt } from '../lib/api';
import { openWhatsApp, parseFormattedNumber, printElement } from '../lib/helpers';
import type { AccountType, AppUser, CollectionReceipt, Customer, CompanySettings, Lang } from '../lib/types';
import { formatReceiptNumber } from '../lib/types';
import {
  DocumentHeader,
  DocInfoRow,
  CustomerBox,
  TotalsBox,
  SignatureRow,
  DocumentFooter,
} from './DocumentLayout';

interface Props {
  lang: Lang;
  customers: Customer[];
  currentUser: AppUser;
  settings: CompanySettings | null;
  initialCustomerId?: string;
  onClose: () => void;
  onCollected: (receipt: CollectionReceipt, customer: Customer) => void;
  onOfflineQueued?: () => void;
}

export default function CollectPaymentModal({
  lang,
  customers,
  currentUser,
  settings,
  initialCustomerId = '',
  onClose,
  onCollected,
  onOfflineQueued,
}: Props) {
  const t = (k: Parameters<typeof T>[1]) => T(lang, k);

  const [selectedId, setSelectedId] = useState(initialCustomerId);
  const [amount, setAmount] = useState(() => {
    const c = customers.find((x) => x.id === initialCustomerId);
    return c && c.unpaid_debt > 0 ? String(c.unpaid_debt) : '';
  });
  const [method, setMethod] = useState<AccountType>('cash');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [doneNo, setDoneNo] = useState<number | null>(null);
  const [doneOfflineRef, setDoneOfflineRef] = useState<string | null>(null);
  const [doneDate, setDoneDate] = useState('');
  const receiptPrintRef = useRef<HTMLDivElement>(null);
  const [doneSnapshot, setDoneSnapshot] = useState<{
    customer: Customer;
    amount: number;
    method: AccountType;
    note: string;
    remaining: number;
  } | null>(null);

  const selected = customers.find((c) => c.id === selectedId) ?? null;

  const options = useMemo(
    () =>
      customers
        .filter((c) => c.unpaid_debt > 0)
        .map((c) => ({
          value: c.id,
          label: c.shop_name ? `${c.shop_name} — ${c.name}` : c.name,
          sublabel: c.phone || undefined,
          keywords: `${c.shop_name} ${c.name} ${c.phone}`,
          right: fmtMoney(lang, c.unpaid_debt),
        })),
    [customers, lang],
  );

  const amountNum = Math.max(0, parseFormattedNumber(amount));

  const submit = async () => {
    if (!selected) return;
    setError('');
    if (amountNum <= 0 || amountNum > selected.unpaid_debt) {
      setError(t('invalidPartial'));
      return;
    }
    setBusy(true);
    try {
      const res = await settleDebt({
        customer_id: selected.id,
        amount: amountNum,
        method,
        note: note.trim(),
        created_by: currentUser.username,
      });
      const nowIso = new Date().toISOString();
      const remainingAfter = Math.max(parseFormattedNumber(selected.unpaid_debt) - amountNum, 0);
      setDoneNo(res.offline ? -1 : res.receiptNo);
      setDoneOfflineRef(res.offline ? res.client_ref : null);
      setDoneDate(nowIso);
      setDoneSnapshot({
        customer: selected,
        amount: amountNum,
        method,
        note: note.trim(),
        remaining: remainingAfter,
      });
      if (res.offline) {
        onOfflineQueued?.();
      } else {
        onCollected(
          {
            id: `new-${res.receiptNo}`,
            number: res.receiptNo,
            customer_id: selected.id,
            amount: amountNum,
            method,
            note: note.trim(),
            created_by: currentUser.username,
            created_at: nowIso,
          },
          selected,
        );
      }
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    } finally {
      setBusy(false);
    }
  };

  const receipt =
    doneNo && doneSnapshot
      ? {
          number: doneNo,
          ...doneSnapshot,
          date: doneDate,
        }
      : null;

  const docLabel = doneOfflineRef
    ? `OFF-${doneOfflineRef.slice(-6)}`
    : receipt
      ? formatReceiptNumber(receipt.number)
      : '';

  const receiptText = (r: NonNullable<typeof receipt>) =>
    `${t('appName')} — ${t('collectionReceipt')} ${docLabel}\n${t('date')}: ${fmtDate(lang, r.date)}\n${t('customerName')}: ${r.customer.name}${r.customer.shop_name ? ` (${r.customer.shop_name})` : ''}\n${t('amount')}: ${fmtMoney(lang, r.amount)}\n${t('paymentMethod')}: ${r.method === 'cash' ? t('cash') : t('mobileMoney')}\n${t('remainingAfter')}: ${fmtMoney(lang, r.remaining)}\n${t('createdBy')}: ${currentUser.username}`;

  return (
    <Modal
      open
      onClose={onClose}
      title={t('collectPayment')}
      size={receipt ? 'lg' : 'md'}
      toolbar={
        receipt ? (
          <div className="flex flex-wrap gap-2 justify-end">
            <Button variant="secondary" onClick={onClose}>
              {t('close')}
            </Button>
            <Button
              variant="secondary"
              onClick={() => openWhatsApp(receipt.customer.phone, receiptText(receipt))}
            >
              <MessageCircle className="w-4 h-4" />
              {t('sendWhatsApp')}
            </Button>
            <Button onClick={() => printElement(receiptPrintRef.current, 'a4')}>
              <Printer className="w-4 h-4" />
              {t('printReceipt')}
            </Button>
          </div>
        ) : undefined
      }
    >
      {!receipt ? (
        <div className="space-y-4">
          <p className="text-xs text-slate-500">{t('collectPaymentDesc')}</p>
          <Field label={t('selectCustomer')}>
            <div className="relative">
              <Search className="absolute top-1/2 -translate-y-1/2 start-3 w-4 h-4 text-slate-400 pointer-events-none z-10" />
              <Autocomplete
                options={options}
                value={selectedId}
                onSelect={setSelectedId}
                placeholder={t('selectCustomerToCollect')}
                emptyText={t('noResults')}
              />
            </div>
          </Field>

          {selected && (
            <>
              {selected.unpaid_debt <= 0 ? (
                <div className="rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 px-4 py-3 text-sm">
                  {t('noDebtSelected')}
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-2 rounded-xl bg-amber-50 border border-amber-100 px-4 py-3">
                    <HandCoins className="w-5 h-5 text-amber-600 shrink-0" />
                    <p className="text-sm text-amber-800">
                      {t('totalOwed')}: <strong>{fmtMoney(lang, selected.unpaid_debt)}</strong>
                    </p>
                  </div>
                  <Field label={`${t('settlementAmount')} (UGX)`}>
                    <MoneyInput value={amount} onChange={setAmount} />
                  </Field>
                  <Field label={t('paymentMethod')}>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setMethod('cash')}
                        className={`rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
                          method === 'cash'
                            ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                            : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        {t('cash')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setMethod('mobile_money')}
                        className={`rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
                          method === 'mobile_money'
                            ? 'border-sky-500 bg-sky-50 text-sky-700'
                            : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        {t('mobileMoney')}
                      </button>
                    </div>
                  </Field>
                  <Field label={t('entryDescription')}>
                    <input className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} />
                  </Field>
                </>
              )}
            </>
          )}

          {error && <ErrorBanner message={error} />}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button onClick={submit} disabled={busy || !selected || selected.unpaid_debt <= 0}>
              <HandCoins className="w-4 h-4" />
              {t('collectPayment')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {doneOfflineRef && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-3 py-2 text-xs print:hidden">
              {t('savedOffline')}
            </div>
          )}
          <div ref={receiptPrintRef} className="print-area">
            <div className="border-2 border-slate-900 rounded-md p-4 sm:p-6 text-xs sm:text-sm bg-white">
              <DocumentHeader
                lang={lang}
                settings={settings}
                titleAr="إيصال استلام نقدية (Receipt)"
                titleEn="Payment Receipt"
                docNumber={docLabel}
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
                <CustomerBox title={t('customerDetails')}>
                  <DocInfoRow label={t('customerName')} value={receipt.customer.name} />
                  {receipt.customer.shop_name && (
                    <DocInfoRow label={t('shopName')} value={receipt.customer.shop_name} />
                  )}
                  {receipt.customer.phone && (
                    <DocInfoRow label={t('phone')} value={<span dir="ltr">{receipt.customer.phone}</span>} />
                  )}
                </CustomerBox>
                <CustomerBox title={t('paymentDetails')}>
                  <DocInfoRow
                    label={t('date')}
                    value={<span dir="ltr">{fmtDate(lang, receipt.date)}</span>}
                  />
                  <DocInfoRow
                    label={t('paymentMethod')}
                    value={receipt.method === 'cash' ? t('cash') : t('mobileMoney')}
                  />
                  <DocInfoRow
                    label={t('remainingAfter')}
                    value={<span dir="ltr" className="whitespace-nowrap">{fmtMoney(lang, receipt.remaining)}</span>}
                  />
                </CustomerBox>
              </div>
              {receipt.note && (
                <div className="border border-slate-300 rounded-md p-2.5 mb-4 text-xs">
                  <span className="text-slate-600 font-semibold">{t('description')}: </span>
                  <span className="text-slate-900">{receipt.note}</span>
                </div>
              )}
              <TotalsBox>
                <div className="flex justify-between py-1 gap-3">
                  <span className="font-bold text-slate-900 text-sm">{t('amount')}</span>
                  <span className="font-bold text-slate-900 text-sm whitespace-nowrap" dir="ltr">
                    {fmtMoney(lang, receipt.amount)}
                  </span>
                </div>
                <div className="flex justify-between py-1 gap-3 border-t border-slate-200">
                  <span className="text-slate-700 text-xs">{t('remainingAfter')}</span>
                  <span className="font-semibold text-slate-900 text-xs whitespace-nowrap" dir="ltr">
                    {fmtMoney(lang, receipt.remaining)}
                  </span>
                </div>
              </TotalsBox>
              <SignatureRow
                labels={[
                  `${t('receivedBy')}: ${currentUser.username}`,
                  t('authorizedSignature'),
                ]}
              />
              <DocumentFooter
                lang={lang}
                settings={settings}
                dateISO={receipt.date}
                createdBy={currentUser.username}
              />
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}

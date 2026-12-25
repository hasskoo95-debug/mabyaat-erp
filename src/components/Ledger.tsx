import { useMemo, useRef, useState } from 'react';
import {
  Wallet,
  ArrowDownToLine,
  ArrowUpFromLine,
  Landmark,
  Lock,
  LockOpen,
  ShieldCheck,
  FileSpreadsheet,
  Pencil,
  Trash2,
  Printer,
} from 'lucide-react';
import {
  Card,
  CardHeader,
  StatCard,
  Field,
  inputClass,
  MoneyInput,
  Button,
  Modal,
  EmptyState,
  ErrorBanner,
  SearchInput,
} from './ui';
import { DocumentHeader, SignatureRow } from './DocumentLayout';
import { t as T, fmtMoney, fmtDate } from '../lib/i18n';
import { friendlyError } from '../lib/supabase';
import { ledgerManual, ledgerUpdateManual, ledgerDeleteManual, closeDay, unlockDay } from '../lib/api';
import {
  dayBounds,
  downloadCsv,
  inRange,
  monthBounds,
  monthISO,
  parseFormattedNumber,
  printElement,
  todayISO,
  toLocalDateKey,
} from '../lib/helpers';
import type {
  AccountType,
  AppUser,
  CompanySettings,
  DayClose,
  EntryType,
  Lang,
  LedgerCategory,
  LedgerEntry,
} from '../lib/types';
import { formatInvoiceNumber } from '../lib/types';

interface Props {
  lang: Lang;
  ledger: LedgerEntry[];
  dayCloses: DayClose[];
  currentUser: AppUser;
  settings?: CompanySettings | null;
  reload: () => Promise<void>;
}

export default function Ledger({
  lang,
  ledger,
  dayCloses,
  currentUser,
  settings = null,
  reload,
}: Props) {
  const t = (k: Parameters<typeof T>[1]) => T(lang, k);
  const isAdmin = currentUser.role === 'admin';

  const cash = ledger
    .filter((e) => e.account === 'cash')
    .reduce((s, e) => s + (e.entry_type === 'deposit' ? e.amount : -e.amount), 0);
  const momo = ledger
    .filter((e) => e.account === 'mobile_money')
    .reduce((s, e) => s + (e.entry_type === 'deposit' ? e.amount : -e.amount), 0);

  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [manualAccount, setManualAccount] = useState<AccountType>('cash');
  const [manualType, setManualType] = useState<EntryType>('deposit');
  const [manualCategory, setManualCategory] = useState<LedgerCategory>('operating_expense');
  const [manualAmount, setManualAmount] = useState('');
  const [manualDesc, setManualDesc] = useState('');

  const [showClose, setShowClose] = useState(false);
  const [closeDate, setCloseDate] = useState(todayISO());
  const [openingCash, setOpeningCash] = useState('0');
  const [openingMomo, setOpeningMomo] = useState('0');
  const [actualCash, setActualCash] = useState('');
  const [actualMomo, setActualMomo] = useState('');
  const [closeNotes, setCloseNotes] = useState('');
  const [unlockFor, setUnlockFor] = useState<DayClose | null>(null);
  const [unlockNote, setUnlockNote] = useState('');
  const [search, setSearch] = useState('');

  // Statement filters
  const [datePreset, setDatePreset] = useState<'today' | 'week' | 'month' | 'all' | 'custom'>('all');
  const [fromDate, setFromDate] = useState(todayISO());
  const [toDate, setToDate] = useState(todayISO());
  const [accountFilter, setAccountFilter] = useState<'all' | AccountType>('all');
  const [typeFilter, setTypeFilter] = useState<'all' | EntryType>('all');
  const statementPrintRef = useRef<HTMLDivElement>(null);

  const applyPreset = (preset: 'today' | 'week' | 'month' | 'all') => {
    setDatePreset(preset);
    const now = new Date();
    const today = todayISO();
    if (preset === 'today') {
      setFromDate(today);
      setToDate(today);
    } else if (preset === 'week') {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
      setFromDate(toLocalDateKey(start));
      setToDate(today);
    } else if (preset === 'month') {
      const mb = monthBounds(monthISO());
      setFromDate(toLocalDateKey(mb.start));
      setToDate(today);
    }
  };

  const openNewManual = () => {
    setEditingEntryId(null);
    setManualAccount('cash');
    setManualType('withdrawal');
    setManualCategory('operating_expense');
    setManualAmount('');
    setManualDesc('');
    setError('');
    setShowManual(true);
  };

  const openEditManual = (entry: LedgerEntry) => {
    setEditingEntryId(entry.id);
    setManualAccount(entry.account);
    setManualType(entry.entry_type);
    setManualCategory(
      entry.category ??
        (entry.entry_type === 'withdrawal' ? 'operating_expense' : 'capital'),
    );
    setManualAmount(String(entry.amount));
    setManualDesc(entry.description);
    setError('');
    setShowManual(true);
  };

  const availableForManual = useMemo(() => {
    const base = manualAccount === 'cash' ? cash : momo;
    if (!editingEntryId) return base;
    const old = ledger.find((e) => e.id === editingEntryId);
    if (!old || old.account !== manualAccount) return base;
    return base - (old.entry_type === 'deposit' ? old.amount : -old.amount);
  }, [manualAccount, cash, momo, editingEntryId, ledger]);

  const categoryLabel = (cat?: LedgerCategory) => {
    if (cat === 'operating_expense') return t('operatingExpense');
    if (cat === 'personal_withdrawal') return t('personalWithdrawal');
    if (cat === 'capital') return t('capitalDeposit');
    return t('otherCategory');
  };

  const doManual = async () => {
    setError('');
    const amount = parseFormattedNumber(manualAmount);
    if (!amount || amount <= 0) {
      setError(t('required'));
      return;
    }
    if (manualType === 'withdrawal' && amount > availableForManual) {
      setError(`${t('exceedsBalance')} (${fmtMoney(lang, availableForManual)})`);
      return;
    }
    setBusy(true);
    try {
      if (editingEntryId) {
        await ledgerUpdateManual({
          caller: currentUser.username,
          id: editingEntryId,
          account: manualAccount,
          entry_type: manualType,
          amount,
          description: manualDesc.trim(),
          category: manualCategory,
        });
      } else {
        await ledgerManual({
          caller: currentUser.username,
          account: manualAccount,
          entry_type: manualType,
          amount,
          description: manualDesc.trim(),
          created_by: currentUser.username,
          category: manualCategory,
        });
      }
      setShowManual(false);
      setEditingEntryId(null);
      setManualAmount('');
      setManualDesc('');
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    } finally {
      setBusy(false);
    }
  };

  const doDeleteManual = async (entry: LedgerEntry) => {
    if (!confirm(`${t('confirmDelete')} (${entry.description})`)) return;
    setError('');
    try {
      await ledgerDeleteManual(currentUser.username, entry.id);
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    }
  };

  const todayClose = dayCloses.find((d) => d.close_date === closeDate) ?? null;

  const openClose = () => {
    const today = todayISO();
    setCloseDate(today);
    // Default opening balance to the previous close's actual counted balance (if any)
    const prev = dayCloses.find((d) => d.close_date < today);
    setOpeningCash(String(prev ? prev.actual_cash : 0));
    setOpeningMomo(String(prev ? prev.actual_momo : 0));
    setActualCash('');
    setActualMomo('');
    setCloseNotes('');
    setError('');
    setShowClose(true);
  };

  const dayStats = useMemo(() => {
    const entries = ledger.filter((e) => e.created_at.slice(0, 10) === closeDate);
    const inCash = entries
      .filter((e) => e.account === 'cash' && e.entry_type === 'deposit')
      .reduce((s, e) => s + e.amount, 0);
    const outCash = entries
      .filter((e) => e.account === 'cash' && e.entry_type === 'withdrawal')
      .reduce((s, e) => s + e.amount, 0);
    const inMomo = entries
      .filter((e) => e.account === 'mobile_money' && e.entry_type === 'deposit')
      .reduce((s, e) => s + e.amount, 0);
    const outMomo = entries
      .filter((e) => e.account === 'mobile_money' && e.entry_type === 'withdrawal')
      .reduce((s, e) => s + e.amount, 0);
    return { inCash, outCash, inMomo, outMomo };
  }, [ledger, closeDate]);

  const expectedForDate = useMemo(() => {
    const opC = parseFormattedNumber(openingCash);
    const opM = parseFormattedNumber(openingMomo);
    return {
      cash: opC + dayStats.inCash - dayStats.outCash,
      momo: opM + dayStats.inMomo - dayStats.outMomo,
    };
  }, [openingCash, openingMomo, dayStats]);

  const doClose = async () => {
    setError('');
    const ac = parseFormattedNumber(actualCash);
    const am = parseFormattedNumber(actualMomo);
    if (actualCash.trim() === '' || actualMomo.trim() === '') {
      setError(t('required'));
      return;
    }
    setBusy(true);
    try {
      await closeDay({
        caller: currentUser.username,
        close_date: closeDate,
        opening_cash: parseFormattedNumber(openingCash),
        opening_momo: parseFormattedNumber(openingMomo),
        expected_cash: expectedForDate.cash,
        expected_momo: expectedForDate.momo,
        actual_cash: ac,
        actual_momo: am,
        notes: closeNotes.trim(),
        created_by: currentUser.username,
      });
      setShowClose(false);
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    } finally {
      setBusy(false);
    }
  };

  const doUnlock = async () => {
    if (!unlockFor) return;
    setError('');
    if (!unlockNote.trim()) {
      setError(t('required'));
      return;
    }
    setBusy(true);
    try {
      await unlockDay({
        caller: currentUser.username,
        close_date: unlockFor.close_date,
        note: unlockNote.trim(),
      });
      setUnlockFor(null);
      setUnlockNote('');
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    } finally {
      setBusy(false);
    }
  };

  const q = search.trim().toLowerCase();
  const filteredLedger = useMemo(() => {
    return ledger.filter((e) => {
      if (accountFilter !== 'all' && e.account !== accountFilter) return false;
      if (typeFilter !== 'all' && e.entry_type !== typeFilter) return false;
      if (datePreset !== 'all') {
        const s = fromDate <= toDate ? fromDate : toDate;
        const end = fromDate <= toDate ? toDate : fromDate;
        if (!inRange(e.created_at, dayBounds(s).start, dayBounds(end).end)) return false;
      }
      if (!q) return true;
      return (
        e.description.toLowerCase().includes(q) ||
        String(e.amount).includes(q) ||
        (e.account === 'cash' ? t('cash') : t('mobileMoney')).toLowerCase().includes(q) ||
        (e.entry_type === 'deposit' ? t('deposit') : t('withdrawal')).toLowerCase().includes(q)
      );
    });
  }, [ledger, accountFilter, typeFilter, datePreset, fromDate, toDate, q, lang]);

  const statementSummary = useMemo(() => {
    const inflows = filteredLedger
      .filter((e) => e.entry_type === 'deposit')
      .reduce((s, e) => s + Number(e.amount), 0);
    const outflows = filteredLedger
      .filter((e) => e.entry_type === 'withdrawal')
      .reduce((s, e) => s + Number(e.amount), 0);
    return { inflows, outflows, net: inflows - outflows };
  }, [filteredLedger]);

  const accountFilterLabel =
    accountFilter === 'cash'
      ? t('cashOnly')
      : accountFilter === 'mobile_money'
        ? t('momoOnly')
        : t('paymentMethodAll');

  const periodLabel =
    datePreset === 'all'
      ? t('allTimeQuick')
      : fromDate === toDate
        ? fromDate
        : `${fromDate <= toDate ? fromDate : toDate} → ${fromDate <= toDate ? toDate : fromDate}`;

  const exportCsv = () => {
    downloadCsv(
      `treasury-statement-${todayISO()}.csv`,
      [t('date'), t('accountType'), t('entryType'), t('category'), t('amount'), t('description'), t('createdBy')],
      filteredLedger.map((e) => [
        fmtDate(lang, e.created_at),
        e.account === 'cash' ? t('cash') : t('mobileMoney'),
        e.entry_type === 'deposit' ? t('deposit') : t('withdrawal'),
        categoryLabel(e.category),
        e.amount,
        e.description,
        e.created_by,
      ]),
    );
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <StatCard label={t('cashBalance')} value={fmtMoney(lang, cash)} icon={<Wallet className="w-5 h-5" />} tone="emerald" />
        <StatCard label={t('mobileMoneyBalance')} value={fmtMoney(lang, momo)} icon={<Landmark className="w-5 h-5" />} tone="sky" />
        <StatCard label={t('totalBalance')} value={fmtMoney(lang, cash + momo)} icon={<ShieldCheck className="w-5 h-5" />} tone="teal" />
      </div>

      <Card>
        <CardHeader
          title={t('transactionLog')}
          icon={<Landmark className="w-5 h-5 text-teal-600" />}
          action={
            <div className="flex flex-wrap items-center gap-2 print:hidden">
              <Button variant="secondary" onClick={exportCsv}>
                <FileSpreadsheet className="w-4 h-4" />
                <span className="hidden sm:inline">{t('exportCsv')}</span>
              </Button>
              <Button variant="secondary" onClick={() => printElement(statementPrintRef.current, 'a4')}>
                <Printer className="w-4 h-4" />
                <span>{t('printLedgerStatement')}</span>
              </Button>
              {isAdmin && (
                <>
                  <Button variant="secondary" onClick={openClose}>
                    <Lock className="w-4 h-4" />
                    {t('dayClose')}
                  </Button>
                  <Button onClick={openNewManual}>
                    <ArrowDownToLine className="w-4 h-4" />
                    {t('manualEntry')}
                  </Button>
                </>
              )}
            </div>
          }
        />
        {error && <div className="px-5 pt-4"><ErrorBanner message={error} /></div>}

        {/* Filters bar (hidden on print) */}
        <div className="px-4 sm:px-5 pt-4 space-y-3 print:hidden">
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                ['today', t('todayQuick')],
                ['week', t('thisWeekQuick')],
                ['month', t('thisMonthQuick')],
                ['all', t('allTimeQuick')],
              ] as ['today' | 'week' | 'month' | 'all', string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => applyPreset(key)}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                  datePreset === key
                    ? 'border-teal-600 bg-teal-600 text-white'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
            <Field label={t('fromDate')}>
              <input
                className={inputClass}
                type="date"
                value={fromDate}
                onChange={(e) => {
                  setFromDate(e.target.value);
                  setDatePreset('custom');
                }}
              />
            </Field>
            <Field label={t('toDate')}>
              <input
                className={inputClass}
                type="date"
                value={toDate}
                onChange={(e) => {
                  setToDate(e.target.value);
                  setDatePreset('custom');
                }}
              />
            </Field>
            <Field label={t('accountType')}>
              <select
                className={inputClass}
                value={accountFilter}
                onChange={(e) => setAccountFilter(e.target.value as 'all' | AccountType)}
              >
                <option value="all">{t('paymentMethodAll')}</option>
                <option value="cash">{t('cashOnly')}</option>
                <option value="mobile_money">{t('momoOnly')}</option>
              </select>
            </Field>
            <Field label={t('entryType')}>
              <select
                className={inputClass}
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as 'all' | EntryType)}
              >
                <option value="all">{t('paymentMethodAll')}</option>
                <option value="deposit">{t('depositsOnly')}</option>
                <option value="withdrawal">{t('withdrawalsOnly')}</option>
              </select>
            </Field>
            <div>
              <SearchInput value={search} onChange={setSearch} placeholder={t('searchPlaceholderLedger')} />
            </div>
          </div>
        </div>

        {/* Printable Statement Area */}
        <div ref={statementPrintRef} className="print-area p-4 sm:p-5 space-y-4">
          <div className="print-only-header">
            <DocumentHeader
              lang={lang}
              settings={settings}
              titleAr={t('treasuryStatementTitle')}
              titleEn="Treasury Statement"
              docNumber={periodLabel}
            />
            <p className="text-xs mb-2">
              {t('accountType')}: <strong>{accountFilterLabel}</strong> · {t('reportPeriod')}:{' '}
              <strong dir="ltr">{periodLabel}</strong> · {t('printedAt')}:{' '}
              <span dir="ltr">{fmtDate(lang, new Date().toISOString())}</span>
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 px-4 py-3">
              <p className="text-xs text-emerald-800">{t('totalInflows')}</p>
              <p className="text-base sm:text-lg font-bold text-emerald-700 whitespace-nowrap" dir="ltr">
                {fmtMoney(lang, statementSummary.inflows)}
              </p>
            </div>
            <div className="rounded-xl border border-rose-200 bg-rose-50/60 px-4 py-3">
              <p className="text-xs text-rose-800">{t('totalOutflows')}</p>
              <p className="text-base sm:text-lg font-bold text-rose-700 whitespace-nowrap" dir="ltr">
                {fmtMoney(lang, statementSummary.outflows)}
              </p>
            </div>
            <div className="rounded-xl border border-teal-200 bg-teal-50/60 px-4 py-3">
              <p className="text-xs text-teal-800">{t('netMovement')}</p>
              <p
                className={`text-base sm:text-lg font-bold whitespace-nowrap ${
                  statementSummary.net >= 0 ? 'text-teal-700' : 'text-rose-700'
                }`}
                dir="ltr"
              >
                {fmtMoney(lang, statementSummary.net)}
              </p>
            </div>
          </div>

          {ledger.length === 0 ? (
            <EmptyState icon={<Landmark className="w-10 h-10" />} text={t('noLedgerEntries')} />
          ) : filteredLedger.length === 0 ? (
            <EmptyState icon={<Landmark className="w-10 h-10" />} text={t('noResults')} />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-slate-200">
              <table className="w-full text-xs sm:text-sm">
                <thead>
                  <tr className="text-slate-600 bg-slate-50 border-b border-slate-200">
                    <th className="text-start px-3 py-2.5 font-semibold whitespace-nowrap">{t('date')}</th>
                    <th className="text-start px-3 py-2.5 font-semibold whitespace-nowrap">{t('accountType')}</th>
                    <th className="text-start px-3 py-2.5 font-semibold whitespace-nowrap">{t('entryType')}</th>
                    <th className="text-start px-3 py-2.5 font-semibold whitespace-nowrap">{t('amount')}</th>
                    <th className="text-start px-3 py-2.5 font-semibold">{t('description')}</th>
                    <th className="text-start px-3 py-2.5 font-semibold whitespace-nowrap">{t('createdBy')}</th>
                    {isAdmin && (
                      <th className="text-start px-3 py-2.5 font-semibold print:hidden">{t('actions')}</th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {filteredLedger.map((e) => (
                    <tr key={e.id} className="border-b border-slate-100 hover:bg-slate-50/60 transition">
                      <td className="px-3 py-2.5 text-slate-600 whitespace-nowrap" dir="ltr">
                        {fmtDate(lang, e.created_at)}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                            e.account === 'cash' ? 'bg-emerald-50 text-emerald-700' : 'bg-sky-50 text-sky-700'
                          }`}
                        >
                          {e.account === 'cash' ? t('cash') : t('mobileMoney')}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1 font-medium ${
                            e.entry_type === 'deposit' ? 'text-emerald-600' : 'text-rose-600'
                          }`}
                        >
                          {e.entry_type === 'deposit' ? (
                            <ArrowDownToLine className="w-3.5 h-3.5 print:hidden" />
                          ) : (
                            <ArrowUpFromLine className="w-3.5 h-3.5 print:hidden" />
                          )}
                          {e.entry_type === 'deposit' ? t('deposit') : t('withdrawal')}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 font-bold text-slate-900 whitespace-nowrap" dir="ltr">
                        {fmtMoney(lang, e.amount)}
                      </td>
                      <td className="px-3 py-2.5 text-slate-700">
                        <span>{e.description}</span>
                        {e.source === 'manual' && e.category && e.category !== 'other' && (
                          <span
                            className={`ms-2 inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${
                              e.category === 'operating_expense'
                                ? 'bg-rose-50 text-rose-700'
                                : e.category === 'personal_withdrawal'
                                  ? 'bg-amber-50 text-amber-700'
                                  : 'bg-emerald-50 text-emerald-700'
                            }`}
                          >
                            {categoryLabel(e.category)}
                          </span>
                        )}
                        {e.source === 'invoice' && e.invoice_number && (
                          <span className="ms-1 text-xs text-slate-400" dir="ltr">
                            {formatInvoiceNumber(e.invoice_number)}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-slate-500 whitespace-nowrap">{e.created_by}</td>
                      {isAdmin && (
                        <td className="px-3 py-2.5 print:hidden">
                          {e.source === 'manual' ? (
                            <div className="flex items-center gap-1">
                              <button
                                onClick={() => openEditManual(e)}
                                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 transition"
                                aria-label={t('editEntry')}
                                title={t('editEntry')}
                              >
                                <Pencil className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => doDeleteManual(e)}
                                className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 transition"
                                aria-label={t('deleteEntry')}
                                title={t('deleteEntry')}
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          ) : (
                            <span className="text-xs text-slate-300">—</span>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="print-only-header pt-4">
            <SignatureRow labels={[t('cashierSignature'), t('managerSignature')]} />
          </div>
        </div>
      </Card>

      {isAdmin && (
        <Card>
          <CardHeader
            title={t('closeHistory')}
            icon={<Lock className="w-5 h-5 text-teal-600" />}
          />
          {dayCloses.length === 0 ? (
            <EmptyState icon={<Lock className="w-10 h-10" />} text={t('noDayCloses')} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-slate-500 border-b border-slate-100">
                    <th className="text-start px-4 py-3 font-medium">{t('closeDate')}</th>
                    <th className="text-start px-4 py-3 font-medium">{t('expectedCash')} / {t('actualCash')}</th>
                    <th className="text-start px-4 py-3 font-medium">{t('expectedMomo')} / {t('actualMomo')}</th>
                    <th className="text-start px-4 py-3 font-medium">{t('difference')}</th>
                    <th className="text-start px-4 py-3 font-medium">{t('status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {dayCloses.map((d) => {
                    const diffCash = d.actual_cash - d.expected_cash;
                    const diffMomo = d.actual_momo - d.expected_momo;
                    const diff = diffCash + diffMomo;
                    return (
                      <tr key={d.id} className="border-b border-slate-50 hover:bg-slate-50/60 transition">
                        <td className="px-4 py-3.5 font-medium text-slate-800" dir="ltr">
                          {d.close_date}
                        </td>
                        <td className="px-4 py-3.5 text-slate-600" dir="ltr">
                          {fmtMoney(lang, d.expected_cash)} / {fmtMoney(lang, d.actual_cash)}
                        </td>
                        <td className="px-4 py-3.5 text-slate-600" dir="ltr">
                          {fmtMoney(lang, d.expected_momo)} / {fmtMoney(lang, d.actual_momo)}
                        </td>
                        <td
                          className={`px-4 py-3.5 font-bold ${
                            diff === 0 ? 'text-emerald-600' : diff > 0 ? 'text-sky-600' : 'text-rose-600'
                          }`}
                          dir="ltr"
                        >
                          {fmtMoney(lang, Math.abs(diff))} {diff === 0 ? t('balanced') : diff > 0 ? t('surplus') : t('shortage')}
                        </td>
                        <td className="px-4 py-3.5">
                          {d.unlocked_by ? (
                            <span className="rounded-full bg-amber-50 text-amber-700 px-2 py-0.5 text-xs font-medium">
                              {t('unlock')} — {d.unlocked_by}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 text-slate-600 px-2 py-0.5 text-xs font-medium">
                              <Lock className="w-3 h-3" />
                              {t('locked')}
                            </span>
                          )}
                          {isAdmin && !d.unlocked_by && (
                            <button
                              onClick={() => {
                                setUnlockFor(d);
                                setUnlockNote('');
                              }}
                              className="ms-2 text-xs text-teal-600 hover:underline"
                            >
                              {t('unlock')}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      <Modal
        open={showManual}
        onClose={() => {
          setShowManual(false);
          setEditingEntryId(null);
        }}
        title={
          editingEntryId
            ? t('editEntry')
            : manualType === 'deposit'
              ? t('deposit')
              : t('withdrawal')
        }
      >
        <div className="space-y-4">
          <Field label={t('accountType')}>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setManualAccount('cash')}
                className={`rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
                  manualAccount === 'cash'
                    ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                    : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {t('cash')}
              </button>
              <button
                type="button"
                onClick={() => setManualAccount('mobile_money')}
                className={`rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
                  manualAccount === 'mobile_money'
                    ? 'border-sky-500 bg-sky-50 text-sky-700'
                    : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {t('mobileMoney')}
              </button>
            </div>
          </Field>
          <Field label={t('entryType')}>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setManualType('deposit')}
                className={`rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
                  manualType === 'deposit'
                    ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                    : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {t('deposit')}
              </button>
              <button
                type="button"
                onClick={() => setManualType('withdrawal')}
                className={`rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
                  manualType === 'withdrawal'
                    ? 'border-rose-500 bg-rose-50 text-rose-700'
                    : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {t('withdrawal')}
              </button>
            </div>
          </Field>
          <Field label={t('category')}>
            <select
              className={inputClass}
              value={manualCategory}
              onChange={(e) => setManualCategory(e.target.value as LedgerCategory)}
            >
              {manualType === 'withdrawal' ? (
                <>
                  <option value="operating_expense">{t('operatingExpense')}</option>
                  <option value="personal_withdrawal">{t('personalWithdrawal')}</option>
                  <option value="other">{t('otherCategory')}</option>
                </>
              ) : (
                <>
                  <option value="capital">{t('capitalDeposit')}</option>
                  <option value="other">{t('otherCategory')}</option>
                </>
              )}
            </select>
          </Field>
          {manualType === 'withdrawal' && (
            <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-700 flex items-center justify-between">
              <span>{t('availableBalance')}</span>
              <strong dir="ltr">{fmtMoney(lang, availableForManual)}</strong>
            </div>
          )}
          <Field label={`${t('amount')} (UGX)`}>
            <MoneyInput value={manualAmount} onChange={setManualAmount} />
          </Field>
          <Field label={t('entryDescription')}>
            <input className={inputClass} value={manualDesc} onChange={(e) => setManualDesc(e.target.value)} />
          </Field>
          {error && <ErrorBanner message={error} />}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setShowManual(false)}>
              {t('cancel')}
            </Button>
            <Button onClick={doManual} disabled={busy}>
              {t('save')}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={showClose} onClose={() => setShowClose(false)} title={t('dayClose')}>
        <div className="space-y-4">
          <p className="text-xs text-slate-400">{t('openBalanceHint')}</p>
          <Field label={t('closeDate')}>
            <input
              className={inputClass}
              type="date"
              value={closeDate}
              onChange={(e) => setCloseDate(e.target.value)}
            />
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label={`${t('openingCash')} (UGX)`}>
              <MoneyInput value={openingCash} onChange={setOpeningCash} />
            </Field>
            <Field label={`${t('openingMomo')} (UGX)`}>
              <MoneyInput value={openingMomo} onChange={setOpeningMomo} />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="rounded-xl bg-slate-50 p-3 space-y-1">
              <p className="text-xs font-semibold text-slate-600">{t('expectedCash')}</p>
              <p className="font-bold text-slate-900" dir="ltr">
                {fmtMoney(lang, expectedForDate.cash)}
              </p>
              <p className="text-[11px] text-emerald-700" dir="ltr">
                + {fmtMoney(lang, dayStats.inCash)}
              </p>
              <p className="text-[11px] text-rose-700" dir="ltr">
                - {fmtMoney(lang, dayStats.outCash)}
              </p>
            </div>
            <div className="rounded-xl bg-slate-50 p-3 space-y-1">
              <p className="text-xs font-semibold text-slate-600">{t('expectedMomo')}</p>
              <p className="font-bold text-slate-900" dir="ltr">
                {fmtMoney(lang, expectedForDate.momo)}
              </p>
              <p className="text-[11px] text-emerald-700" dir="ltr">
                + {fmtMoney(lang, dayStats.inMomo)}
              </p>
              <p className="text-[11px] text-rose-700" dir="ltr">
                - {fmtMoney(lang, dayStats.outMomo)}
              </p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Field label={`${t('actualCash')} (UGX)`}>
              <MoneyInput value={actualCash} onChange={setActualCash} />
            </Field>
            <Field label={`${t('actualMomo')} (UGX)`}>
              <MoneyInput value={actualMomo} onChange={setActualMomo} />
            </Field>
          </div>
          {(() => {
            const diffCash = parseFormattedNumber(actualCash) - expectedForDate.cash;
            const diffMomo = parseFormattedNumber(actualMomo) - expectedForDate.momo;
            const diff = diffCash + diffMomo;
            return (
              <div
                className={`rounded-xl px-4 py-3 text-sm font-medium ${
                  diff === 0
                    ? 'bg-emerald-50 text-emerald-700'
                    : diff > 0
                      ? 'bg-sky-50 text-sky-700'
                      : 'bg-rose-50 text-rose-700'
                }`}
              >
                {t('difference')}: {fmtMoney(lang, Math.abs(diff))}{' '}
                {diff === 0 ? t('balanced') : diff > 0 ? t('surplus') : t('shortage')}
              </div>
            );
          })()}
          <Field label={t('description')}>
            <input className={inputClass} value={closeNotes} onChange={(e) => setCloseNotes(e.target.value)} />
          </Field>
          {error && <ErrorBanner message={error} />}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setShowClose(false)}>
              {t('cancel')}
            </Button>
            <Button onClick={doClose} disabled={busy}>
              <Lock className="w-4 h-4" />
              {t('saveClose')}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={!!unlockFor}
        onClose={() => setUnlockFor(null)}
        title={`${t('unlock')} — ${unlockFor?.close_date ?? ''}`}
      >
        <div className="space-y-4">
          <Field label={t('unlockNote')}>
            <input className={inputClass} value={unlockNote} onChange={(e) => setUnlockNote(e.target.value)} />
          </Field>
          {error && <ErrorBanner message={error} />}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setUnlockFor(null)}>
              {t('cancel')}
            </Button>
            <Button onClick={doUnlock} disabled={busy}>
              <LockOpen className="w-4 h-4" />
              {t('unlock')}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

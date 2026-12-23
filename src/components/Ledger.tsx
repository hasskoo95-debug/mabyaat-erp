import { useMemo, useState } from 'react';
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
} from 'lucide-react';
import {
  Card,
  CardHeader,
  StatCard,
  Field,
  inputClass,
  Button,
  Modal,
  EmptyState,
  ErrorBanner,
  SearchInput,
} from './ui';
import { t as T, fmtMoney, fmtDate } from '../lib/i18n';
import { friendlyError } from '../lib/supabase';
import { ledgerManual, ledgerUpdateManual, ledgerDeleteManual, closeDay, unlockDay } from '../lib/api';
import { downloadCsv, todayISO } from '../lib/helpers';
import type {
  AccountType,
  AppUser,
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
  reload: () => Promise<void>;
}

export default function Ledger({ lang, ledger, dayCloses, currentUser, reload }: Props) {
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
    const amount = Number(manualAmount);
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
    const opC = Number(openingCash) || 0;
    const opM = Number(openingMomo) || 0;
    return {
      cash: opC + dayStats.inCash - dayStats.outCash,
      momo: opM + dayStats.inMomo - dayStats.outMomo,
    };
  }, [openingCash, openingMomo, dayStats]);

  const doClose = async () => {
    setError('');
    const ac = Number(actualCash);
    const am = Number(actualMomo);
    if (Number.isNaN(ac) || Number.isNaN(am)) {
      setError(t('required'));
      return;
    }
    setBusy(true);
    try {
      await closeDay({
        caller: currentUser.username,
        close_date: closeDate,
        opening_cash: Number(openingCash) || 0,
        opening_momo: Number(openingMomo) || 0,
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

  const exportCsv = () => {
    downloadCsv(
      `ledger-${new Date().toISOString().slice(0, 10)}.csv`,
      [t('date'), t('accountType'), t('entryType'), t('amount'), t('description'), t('createdBy')],
      ledger.map((e) => [
        fmtDate(lang, e.created_at),
        e.account === 'cash' ? t('cash') : t('mobileMoney'),
        e.entry_type === 'deposit' ? t('deposit') : t('withdrawal'),
        e.amount,
        e.description,
        e.created_by,
      ]),
    );
  };

  const q = search.trim().toLowerCase();
  const filteredLedger = q
    ? ledger.filter(
        (e) =>
          e.description.toLowerCase().includes(q) ||
          String(e.amount).includes(q) ||
          (e.account === 'cash' ? t('cash') : t('mobileMoney')).toLowerCase().includes(q) ||
          (e.entry_type === 'deposit' ? t('deposit') : t('withdrawal')).toLowerCase().includes(q),
      )
    : ledger;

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
            <div className="flex items-center gap-2">
              <Button variant="secondary" onClick={exportCsv}>
                <FileSpreadsheet className="w-4 h-4" />
                <span className="hidden sm:inline">{t('exportCsv')}</span>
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
        {ledger.length > 0 && (
          <div className="px-5 pt-4">
            <SearchInput value={search} onChange={setSearch} placeholder={t('searchPlaceholderLedger')} />
          </div>
        )}
        {ledger.length === 0 ? (
          <EmptyState icon={<Landmark className="w-10 h-10" />} text={t('noLedgerEntries')} />
        ) : filteredLedger.length === 0 ? (
          <EmptyState icon={<Landmark className="w-10 h-10" />} text={t('noResults')} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-slate-500 border-b border-slate-100">
                  <th className="text-start px-4 py-3 font-medium">{t('date')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('accountType')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('entryType')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('amount')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('description')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('createdBy')}</th>
                  {isAdmin && <th className="text-start px-4 py-3 font-medium">{t('actions')}</th>}
                </tr>
              </thead>
              <tbody>
                {filteredLedger.map((e) => (
                  <tr key={e.id} className="border-b border-slate-50 hover:bg-slate-50/60 transition">
                    <td className="px-4 py-3.5 text-slate-500 whitespace-nowrap">{fmtDate(lang, e.created_at)}</td>
                    <td className="px-4 py-3.5">
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                          e.account === 'cash' ? 'bg-emerald-50 text-emerald-700' : 'bg-sky-50 text-sky-700'
                        }`}
                      >
                        {e.account === 'cash' ? t('cash') : t('mobileMoney')}
                      </span>
                    </td>
                    <td className="px-4 py-3.5">
                      <span
                        className={`inline-flex items-center gap-1 font-medium ${
                          e.entry_type === 'deposit' ? 'text-emerald-600' : 'text-rose-600'
                        }`}
                      >
                        {e.entry_type === 'deposit' ? (
                          <ArrowDownToLine className="w-3.5 h-3.5" />
                        ) : (
                          <ArrowUpFromLine className="w-3.5 h-3.5" />
                        )}
                        {e.entry_type === 'deposit' ? t('deposit') : t('withdrawal')}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 font-bold text-slate-900" dir="ltr">
                      {fmtMoney(lang, e.amount)}
                    </td>
                    <td className="px-4 py-3.5 text-slate-600">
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
                    <td className="px-4 py-3.5 text-slate-500">{e.created_by}</td>
                    {isAdmin && (
                      <td className="px-4 py-3.5">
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
            <input
              className={inputClass}
              type="number"
              min="0"
              value={manualAmount}
              onChange={(e) => setManualAmount(e.target.value)}
            />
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
              <input
                className={inputClass}
                type="number"
                min="0"
                value={openingCash}
                onChange={(e) => setOpeningCash(e.target.value)}
              />
            </Field>
            <Field label={`${t('openingMomo')} (UGX)`}>
              <input
                className={inputClass}
                type="number"
                min="0"
                value={openingMomo}
                onChange={(e) => setOpeningMomo(e.target.value)}
              />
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
              <input
                className={inputClass}
                type="number"
                min="0"
                value={actualCash}
                onChange={(e) => setActualCash(e.target.value)}
              />
            </Field>
            <Field label={`${t('actualMomo')} (UGX)`}>
              <input
                className={inputClass}
                type="number"
                min="0"
                value={actualMomo}
                onChange={(e) => setActualMomo(e.target.value)}
              />
            </Field>
          </div>
          {(() => {
            const diffCash = (Number(actualCash) || 0) - expectedForDate.cash;
            const diffMomo = (Number(actualMomo) || 0) - expectedForDate.momo;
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

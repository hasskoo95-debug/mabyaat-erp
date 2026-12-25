import { useState } from 'react';
import {
  Package,
  Plus,
  Trash2,
  Boxes,
  Pencil,
  PackagePlus,
  AlertTriangle,
  ClipboardList,
  FileSpreadsheet,
  Scale,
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
import { t as T, fmtMoney, fmtDate, fmtNumber } from '../lib/i18n';
import { downloadCsv, parseFormattedNumber } from '../lib/helpers';
import { friendlyError } from '../lib/supabase';
import { insertProduct, updateProduct, deleteProduct, restock, adjustStock, nextProductCode } from '../lib/api';
import type { Lang, Product, StockMovement, Customer, AppUser } from '../lib/types';

interface Props {
  lang: Lang;
  products: Product[];
  movements: StockMovement[];
  customers: Customer[];
  currentUser: AppUser;
  reload: () => Promise<void>;
}

const SIZE_UNITS = ['ml', 'L', 'g', 'kg'];

export default function Inventory({ lang, products, movements, customers, currentUser, reload }: Props) {
  const t = (k: Parameters<typeof T>[1]) => T(lang, k);
  const isAdmin = currentUser.role === 'admin';

  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [lowStockOnly, setLowStockOnly] = useState(false);
  const [form, setForm] = useState({
    product_code: '',
    name: '',
    pack_type: '',
    units_per_pack: '12',
    size_value: '',
    size_unit: 'ml',
    cost_price: '',
    regular_price: '',
    warehouse_price: '',
    stock_packs: '0',
    stock_loose: '0',
    min_stock_units: '0',
  });

  const [restockFor, setRestockFor] = useState<Product | null>(null);
  const [restockPacks, setRestockPacks] = useState('');
  const [restockUnits, setRestockUnits] = useState('');
  const [restockNote, setRestockNote] = useState('');
  const [restockError, setRestockError] = useState('');
  const [showLog, setShowLog] = useState(false);
  const [logProductId, setLogProductId] = useState<string | null>(null);

  // Stock adjustment (damaged/loss or surplus)
  const [adjustFor, setAdjustFor] = useState<Product | null>(null);
  const [adjustType, setAdjustType] = useState<'adjustment_loss' | 'adjustment_surplus'>('adjustment_loss');
  const [adjustPacks, setAdjustPacks] = useState('');
  const [adjustUnits, setAdjustUnits] = useState('');
  const [adjustNote, setAdjustNote] = useState('');
  const [adjustError, setAdjustError] = useState('');
  const [adjustBusy, setAdjustBusy] = useState(false);

  const visibleMovements = logProductId
    ? movements.filter((m) => m.product_id === logProductId)
    : movements;
  const logProduct = logProductId
    ? products.find((p) => p.id === logProductId) ?? null
    : null;

  const isProductLow = (p: Product) =>
    p.stock_units <= 0 || (p.min_stock_units > 0 && p.stock_units <= p.min_stock_units);
  const lowStock = products.filter(isProductLow);
  const q = search.trim().toLowerCase();
  const filteredProducts = products.filter((p) => {
    if (lowStockOnly && !isProductLow(p)) return false;
    if (!q) return true;
    return (
      p.name.toLowerCase().includes(q) ||
      String(p.product_code ?? '').includes(q)
    );
  });
  const productByCode = (name: string, code: number | null) =>
    `${code != null ? `${code} — ` : ''}${name}`;
  const customerLabel = (id: string | null) => {
    if (!id) return '';
    const c = customers.find((x) => x.id === id);
    return c ? c.shop_name || c.name : '';
  };

  const openAdd = () => {
    setEditingId(null);
    setForm({
      product_code: '', name: '', pack_type: '', units_per_pack: '12', size_value: '', size_unit: 'ml',
      cost_price: '', regular_price: '', warehouse_price: '', stock_packs: '0',
      stock_loose: '0', min_stock_units: '0',
    });
    setError('');
    setShowForm(true);
    nextProductCode()
      .then((code) => setForm((f) => (f.product_code === '' ? { ...f, product_code: String(code) } : f)))
      .catch(() => {});
  };

  const openEdit = (p: Product) => {
    setEditingId(p.id);
    const packs = Math.floor(p.stock_units / p.units_per_pack);
    const loose = p.stock_units % p.units_per_pack;
    setForm({
      product_code: p.product_code != null ? String(p.product_code) : '',
      name: p.name,
      pack_type: p.pack_type,
      units_per_pack: String(p.units_per_pack),
      size_value: String(p.size_value),
      size_unit: p.size_unit || 'ml',
      cost_price: String(p.cost_price ?? 0),
      regular_price: String(p.regular_price),
      warehouse_price: String(p.warehouse_price),
      stock_packs: String(packs),
      stock_loose: String(loose),
      min_stock_units: String(p.min_stock_units),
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
    const unitsPerPack = Math.max(1, Math.floor(parseFormattedNumber(form.units_per_pack) || 1));
    const codeNum = form.product_code.trim() === '' ? null : Math.floor(parseFormattedNumber(form.product_code));
    if (form.product_code.trim() !== '' && (codeNum == null || Number.isNaN(codeNum) || codeNum < 0)) {
      setError(t('required'));
      return;
    }
    const values = {
      product_code: codeNum,
      name: form.name.trim(),
      pack_type: form.pack_type.trim(),
      units_per_pack: unitsPerPack,
      size_value: parseFormattedNumber(form.size_value),
      size_unit: form.size_unit,
      cost_price: Math.max(0, parseFormattedNumber(form.cost_price)),
      regular_price: Math.max(0, parseFormattedNumber(form.regular_price)),
      warehouse_price: Math.max(0, parseFormattedNumber(form.warehouse_price)),
      stock_units:
        Math.max(0, Math.floor(parseFormattedNumber(form.stock_packs))) * unitsPerPack +
        Math.max(0, Math.floor(parseFormattedNumber(form.stock_loose))),
      min_stock_units: Math.max(0, Math.floor(parseFormattedNumber(form.min_stock_units))),
    };
    setBusy(true);
    try {
      if (editingId) {
        await updateProduct(editingId, values);
      } else {
        await insertProduct(values);
      }
      setShowForm(false);
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (p: Product) => {
    if (!confirm(`${t('confirmDelete')} (${p.name})`)) return;
    setError('');
    try {
      await deleteProduct(p.id);
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    }
  };

  const doRestock = async () => {
    if (!restockFor) return;
    setRestockError('');
    const packs = Math.floor(Number(restockPacks) || 0);
    const units = Math.floor(Number(restockUnits) || 0);
    if (packs + units <= 0) {
      setRestockError(t('required'));
      return;
    }
    try {
      await restock(restockFor.id, packs, units, restockNote.trim(), currentUser.username);
      setRestockFor(null);
      setRestockPacks('');
      setRestockUnits('');
      setRestockNote('');
      await reload();
    } catch (e) {
      setRestockError(friendlyError((e as Error).message, lang));
    }
  };

  const doAdjust = async () => {
    if (!adjustFor) return;
    setAdjustError('');
    const packs = Math.max(0, Math.floor(parseFormattedNumber(adjustPacks)));
    const units = Math.max(0, Math.floor(parseFormattedNumber(adjustUnits)));
    if (packs + units <= 0) {
      setAdjustError(t('required'));
      return;
    }
    const totalUnits = packs * adjustFor.units_per_pack + units;
    if (adjustType === 'adjustment_loss' && totalUnits > adjustFor.stock_units) {
      setAdjustError(
        `${t('insufficientStockWarning')} (${t('available')}: ${fmtNumber(lang, adjustFor.stock_units)})`,
      );
      return;
    }
    setAdjustBusy(true);
    try {
      await adjustStock({
        caller: currentUser.username,
        product_id: adjustFor.id,
        type: adjustType,
        packs,
        units,
        note: adjustNote.trim(),
      });
      setAdjustFor(null);
      setAdjustPacks('');
      setAdjustUnits('');
      setAdjustNote('');
      await reload();
    } catch (e) {
      setAdjustError(friendlyError((e as Error).message, lang));
    } finally {
      setAdjustBusy(false);
    }
  };

  const exportCsv = () => {
    downloadCsv(
      `inventory-${new Date().toISOString().slice(0, 10)}.csv`,
      [
        t('productCode'), t('productName'), t('packType'), t('unitsPerPack'), t('sizeValue'), t('sizeUnit'),
        ...(isAdmin ? [t('unitCost')] : []),
        t('regularPrice'), t('warehousePrice'), t('stockDisplay') + ' (units)',
        t('minStockAlert'),
      ],
      filteredProducts.map((p) => [
        p.product_code ?? '', p.name, p.pack_type, p.units_per_pack, p.size_value, p.size_unit,
        ...(isAdmin ? [p.cost_price ?? 0] : []),
        p.regular_price, p.warehouse_price, p.stock_units, p.min_stock_units,
      ]),
    );
  };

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

      <Card>
        <CardHeader
          title={t('products')}
          icon={<Boxes className="w-5 h-5 text-teal-600" />}
          action={
            <div className="flex items-center gap-2">
              <Button variant="secondary" onClick={exportCsv}>
                <FileSpreadsheet className="w-4 h-4" />
                <span className="hidden sm:inline">{t('exportCsv')}</span>
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setLogProductId(null);
                  setShowLog(true);
                }}
              >
                <ClipboardList className="w-4 h-4" />
                <span className="hidden sm:inline">{t('movementLog')}</span>
              </Button>
              {isAdmin && (
                <Button onClick={openAdd}>
                  <Plus className="w-4 h-4" />
                  <span className="hidden sm:inline">{t('addProduct')}</span>
                </Button>
              )}
            </div>
          }
        />
        {error && <div className="px-5 pt-4"><ErrorBanner message={error} /></div>}
        {products.length > 0 && (
          <div className="px-4 sm:px-5 pt-4 flex flex-wrap items-center gap-3">
            <div className="flex-1 min-w-[200px]">
              <SearchInput value={search} onChange={setSearch} placeholder={t('searchPlaceholderProducts')} />
            </div>
            <button
              type="button"
              onClick={() => setLowStockOnly((v) => !v)}
              className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-xs sm:text-sm font-medium transition whitespace-nowrap ${
                lowStockOnly
                  ? 'border-rose-500 bg-rose-600 text-white shadow-sm'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-rose-50 hover:border-rose-300 hover:text-rose-700'
              }`}
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{t('lowStockOnly')}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[11px] font-bold ${
                  lowStockOnly ? 'bg-white/20 text-white' : 'bg-rose-100 text-rose-700'
                }`}
              >
                {lowStock.length}
              </span>
            </button>
          </div>
        )}
        {filteredProducts.length === 0 ? (
          <EmptyState
            icon={<Package className="w-10 h-10" />}
            text={products.length > 0 ? t('noResults') : t('noProducts')}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs sm:text-sm">
              <thead>
                <tr className="text-slate-600 border-b border-slate-100">
                  <th className="text-start px-2.5 py-2.5 font-medium whitespace-nowrap">{t('productCode')}</th>
                  <th className="text-start px-2.5 py-2.5 font-medium">{t('productName')}</th>
                  <th className="text-start px-2.5 py-2.5 font-medium whitespace-nowrap">{t('packType')}</th>
                  {isAdmin && <th className="text-start px-2.5 py-2.5 font-medium whitespace-nowrap">{t('unitCost')}</th>}
                  <th className="text-start px-2.5 py-2.5 font-medium whitespace-nowrap">{t('regularPrice')}</th>
                  <th className="text-start px-2.5 py-2.5 font-medium whitespace-nowrap">{t('warehousePrice')}</th>
                  <th className="text-start px-2.5 py-2.5 font-medium whitespace-nowrap">{t('stockDisplay')}</th>
                  <th className="text-start px-2.5 py-2.5 font-medium whitespace-nowrap">{t('stockStatus')}</th>
                  <th className="text-start px-2.5 py-2.5 font-medium whitespace-nowrap">{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {filteredProducts.map((p) => {
                  const isOut = p.stock_units <= 0;
                  const isLow = !isOut && p.min_stock_units > 0 && p.stock_units <= p.min_stock_units;
                  return (
                    <tr
                      key={p.id}
                      className={`border-b border-slate-50 transition ${
                        isOut ? 'bg-rose-50/90' : isLow ? 'bg-amber-50/70' : 'hover:bg-slate-50/60'
                      }`}
                    >
                      <td className="px-2.5 py-2.5 text-slate-500 font-medium whitespace-nowrap" dir="ltr">
                        {p.product_code ?? '—'}
                      </td>
                      <td className="px-2.5 py-2.5">
                        <p className="font-medium text-slate-800">{p.name}</p>
                        {p.size_value > 0 && (
                          <p className="text-[11px] text-slate-400" dir="ltr">
                            {p.size_value} {p.size_unit}
                          </p>
                        )}
                      </td>
                      <td className="px-2.5 py-2.5 text-slate-600 whitespace-nowrap">
                        {p.pack_type || '—'}
                        <span className="block text-[11px] text-slate-400" dir="ltr">
                          {fmtNumber(lang, p.units_per_pack)}×
                        </span>
                      </td>
                      {isAdmin && (
                        <td className="px-2.5 py-2.5 text-slate-600 whitespace-nowrap">
                          <span dir="ltr">{fmtMoney(lang, p.cost_price ?? 0)}</span>
                          <span className="block text-[11px] text-slate-400" dir="ltr">
                            {fmtMoney(lang, (p.cost_price ?? 0) * p.units_per_pack)}
                          </span>
                        </td>
                      )}
                      <td className="px-2.5 py-2.5 text-slate-700 whitespace-nowrap">
                        <span dir="ltr">{fmtMoney(lang, p.regular_price)}</span>
                        <span className="block text-[11px] text-slate-400" dir="ltr">
                          {fmtMoney(lang, p.regular_price * p.units_per_pack)}
                        </span>
                      </td>
                      <td className="px-2.5 py-2.5 text-slate-700 whitespace-nowrap">
                        <span dir="ltr">{fmtMoney(lang, p.warehouse_price)}</span>
                        <span className="block text-[11px] text-slate-400" dir="ltr">
                          {fmtMoney(lang, p.warehouse_price * p.units_per_pack)}
                        </span>
                      </td>
                      <td className="px-2.5 py-2.5 whitespace-nowrap">
                        <span
                          className={`inline-flex flex-col rounded-lg px-2 py-1 text-[11px] font-medium ${
                            isOut
                              ? 'bg-rose-100 text-rose-700'
                              : isLow
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-emerald-50 text-emerald-700'
                          }`}
                        >
                          <span dir="ltr">
                            {Math.floor(p.stock_units / p.units_per_pack)} {t('packsCount')} +{' '}
                            {p.stock_units % p.units_per_pack} {t('unitsSold')}
                          </span>
                          <span dir="ltr" className="text-[10px] opacity-80">
                            {fmtNumber(lang, p.stock_units)} {t('unitsSold')}
                          </span>
                        </span>
                      </td>
                      <td className="px-2.5 py-2.5 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                            isOut
                              ? 'bg-rose-600 text-white'
                              : isLow
                                ? 'bg-amber-500 text-white'
                                : 'bg-emerald-100 text-emerald-800'
                          }`}
                        >
                          {isOut ? t('statusOut') : isLow ? t('statusLow') : t('statusAvailable')}
                        </span>
                      </td>
                      <td className="px-2 py-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-0.5">
                          <button
                            onClick={() => {
                              setLogProductId(p.id);
                              setShowLog(true);
                            }}
                            className="p-1.5 rounded-lg text-teal-600 hover:bg-teal-50 transition"
                            aria-label={t('stockCard')}
                            title={t('stockCard')}
                          >
                            <ClipboardList className="w-4 h-4" />
                          </button>
                          {isAdmin && (
                            <>
                              <button
                                onClick={() => {
                                  setAdjustFor(p);
                                  setAdjustType('adjustment_loss');
                                  setAdjustPacks('');
                                  setAdjustUnits('');
                                  setAdjustNote('');
                                  setAdjustError('');
                                }}
                                className="p-1.5 rounded-lg text-amber-600 hover:bg-amber-50 transition"
                                aria-label={t('stockAdjustment')}
                                title={t('stockAdjustment')}
                              >
                                <Scale className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => {
                                  setRestockFor(p);
                                  setRestockPacks('');
                                  setRestockUnits('');
                                  setRestockNote('');
                                  setRestockError('');
                                }}
                                className="p-1.5 rounded-lg text-emerald-600 hover:bg-emerald-50 transition"
                                aria-label={t('restock')}
                                title={t('restock')}
                              >
                                <PackagePlus className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => openEdit(p)}
                                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 transition"
                                aria-label={t('editProduct')}
                              >
                                <Pencil className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => remove(p)}
                                className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 transition"
                                aria-label={t('deleteProduct')}
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </>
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

      <Modal
        open={showForm}
        onClose={() => setShowForm(false)}
        title={editingId ? t('editProduct') : t('addProduct')}
      >
        <div className="space-y-4">
          <div className="grid grid-cols-3 gap-4 items-end">
            <Field label={t('productCode')}>
              <input
                className={inputClass}
                dir="ltr"
                type="number"
                min="0"
                placeholder={t('productCodeHint')}
                value={form.product_code}
                onChange={(e) => setForm({ ...form, product_code: e.target.value })}
              />
            </Field>
            <div className="col-span-2">
              <Field label={t('productName')}>
                <input
                  className={inputClass}
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </Field>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Field label={t('packType')}>
              <input
                className={inputClass}
                placeholder={t('packTypeHint')}
                value={form.pack_type}
                onChange={(e) => setForm({ ...form, pack_type: e.target.value })}
              />
            </Field>
            <Field label={t('unitsPerPack')}>
              <input
                className={inputClass}
                type="number"
                min="1"
                value={form.units_per_pack}
                onChange={(e) => setForm({ ...form, units_per_pack: e.target.value })}
              />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Field label={t('sizeValue')}>
              <input
                className={inputClass}
                type="number"
                min="0"
                step="0.001"
                value={form.size_value}
                onChange={(e) => setForm({ ...form, size_value: e.target.value })}
              />
            </Field>
            <Field label={t('sizeUnit')}>
              <select
                className={inputClass}
                value={form.size_unit}
                onChange={(e) => setForm({ ...form, size_unit: e.target.value })}
              >
                {SIZE_UNITS.map((u) => (
                  <option key={u} value={u}>{u}</option>
                ))}
              </select>
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label={`${t('unitCost')} (UGX)`}>
              <MoneyInput
                value={form.cost_price}
                onChange={(v) => setForm({ ...form, cost_price: v })}
              />
            </Field>
            <Field label={`${t('regularPrice')} (UGX)`}>
              <MoneyInput
                value={form.regular_price}
                onChange={(v) => setForm({ ...form, regular_price: v })}
              />
            </Field>
            <Field label={`${t('warehousePrice')} (UGX)`}>
              <MoneyInput
                value={form.warehouse_price}
                onChange={(v) => setForm({ ...form, warehouse_price: v })}
              />
            </Field>
          </div>
          <div className="grid grid-cols-3 gap-4">
            <Field label={t('packsCount')}>
              <input
                className={inputClass}
                type="number"
                min="0"
                value={form.stock_packs}
                onChange={(e) => setForm({ ...form, stock_packs: e.target.value })}
              />
            </Field>
            <Field label={t('looseUnits')}>
              <input
                className={inputClass}
                type="number"
                min="0"
                value={form.stock_loose}
                onChange={(e) => setForm({ ...form, stock_loose: e.target.value })}
              />
            </Field>
            <Field label={t('minStockAlert')}>
              <input
                className={inputClass}
                type="number"
                min="0"
                value={form.min_stock_units}
                onChange={(e) => setForm({ ...form, min_stock_units: e.target.value })}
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

      <Modal
        open={!!restockFor}
        onClose={() => setRestockFor(null)}
        title={`${t('restockTitle')} — ${restockFor?.name ?? ''}`}
      >
        <div className="space-y-4">
          <p className="text-sm text-slate-500">
            {t('currentStock')}:{' '}
            <strong className="text-slate-800" dir="ltr">
              {fmtNumber(lang, restockFor?.stock_units ?? 0)} {t('unitsSold')}
            </strong>
          </p>
          <div className="grid grid-cols-2 gap-4">
            <Field label={t('packsCount')}>
              <input
                className={inputClass}
                type="number"
                min="0"
                value={restockPacks}
                onChange={(e) => setRestockPacks(e.target.value)}
              />
            </Field>
            <Field label={t('looseUnits')}>
              <input
                className={inputClass}
                type="number"
                min="0"
                value={restockUnits}
                onChange={(e) => setRestockUnits(e.target.value)}
              />
            </Field>
          </div>
          <Field label={t('restockNote')}>
            <input
              className={inputClass}
              value={restockNote}
              onChange={(e) => setRestockNote(e.target.value)}
            />
          </Field>
          {restockError && <ErrorBanner message={restockError} />}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setRestockFor(null)}>
              {t('cancel')}
            </Button>
            <Button onClick={doRestock}>
              <PackagePlus className="w-4 h-4" />
              {t('restock')}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={!!adjustFor}
        onClose={() => setAdjustFor(null)}
        title={`${t('stockAdjustment')} — ${adjustFor?.name ?? ''}`}
      >
        {adjustFor && (() => {
          const adjPacks = Math.max(0, Math.floor(parseFormattedNumber(adjustPacks)));
          const adjUnits = Math.max(0, Math.floor(parseFormattedNumber(adjustUnits)));
          const adjTotalUnits = adjPacks * adjustFor.units_per_pack + adjUnits;
          const adjCost = adjTotalUnits * (adjustFor.cost_price ?? 0);
          return (
            <div className="space-y-4">
              <p className="text-sm text-slate-600">
                {t('currentStock')}:{' '}
                <strong className="text-slate-900" dir="ltr">
                  {fmtNumber(lang, adjustFor.stock_units)} {t('unitsSold')}
                </strong>
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setAdjustType('adjustment_loss')}
                  className={`rounded-lg border px-3 py-2.5 text-xs sm:text-sm font-medium transition ${
                    adjustType === 'adjustment_loss'
                      ? 'border-rose-500 bg-rose-50 text-rose-700'
                      : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {t('adjustmentLoss')}
                </button>
                <button
                  type="button"
                  onClick={() => setAdjustType('adjustment_surplus')}
                  className={`rounded-lg border px-3 py-2.5 text-xs sm:text-sm font-medium transition ${
                    adjustType === 'adjustment_surplus'
                      ? 'border-teal-500 bg-teal-50 text-teal-700'
                      : 'border-slate-300 text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {t('adjustmentSurplus')}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <Field label={t('packsCount')}>
                  <input
                    className={inputClass}
                    type="number"
                    min="0"
                    value={adjustPacks}
                    onChange={(e) => setAdjustPacks(e.target.value)}
                  />
                </Field>
                <Field label={t('looseUnits')}>
                  <input
                    className={inputClass}
                    type="number"
                    min="0"
                    value={adjustUnits}
                    onChange={(e) => setAdjustUnits(e.target.value)}
                  />
                </Field>
              </div>
              {adjustType === 'adjustment_loss' && adjTotalUnits > 0 && (
                <div className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs sm:text-sm text-rose-800 flex items-center justify-between">
                  <span>{t('estimatedLossCost')}</span>
                  <strong dir="ltr">{fmtMoney(lang, adjCost)}</strong>
                </div>
              )}
              <Field label={t('adjustmentReason')}>
                <input
                  className={inputClass}
                  value={adjustNote}
                  onChange={(e) => setAdjustNote(e.target.value)}
                />
              </Field>
              {adjustError && <ErrorBanner message={adjustError} />}
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="secondary" onClick={() => setAdjustFor(null)}>
                  {t('cancel')}
                </Button>
                <Button
                  variant={adjustType === 'adjustment_loss' ? 'danger' : 'primary'}
                  onClick={doAdjust}
                  disabled={adjustBusy}
                >
                  <Scale className="w-4 h-4" />
                  {t('save')}
                </Button>
              </div>
            </div>
          );
        })()}
      </Modal>

      <Modal
        open={showLog}
        size="xl"
        onClose={() => {
          setShowLog(false);
          setLogProductId(null);
        }}
        title={
          logProduct ? `${t('stockCard')} — ${logProduct.name}` : t('movementLog')
        }
      >
        {visibleMovements.length === 0 ? (
          <EmptyState icon={<ClipboardList className="w-10 h-10" />} text={t('noMovements')} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs sm:text-sm">
              <thead>
                <tr className="text-slate-600 border-b border-slate-200 bg-slate-50">
                  <th className="text-start px-2 py-2.5 font-semibold whitespace-nowrap">{t('date')}</th>
                  <th className="text-start px-2 py-2.5 font-semibold whitespace-nowrap">{t('productCode')}</th>
                  <th className="text-start px-2 py-2.5 font-semibold whitespace-nowrap">{t('movementType')}</th>
                  <th className="text-start px-2 py-2.5 font-semibold whitespace-nowrap">{t('quantity')}</th>
                  <th className="text-start px-2 py-2.5 font-semibold">{t('linkedCustomer')}</th>
                  <th className="text-start px-2 py-2.5 font-semibold whitespace-nowrap">{t('invoiceNo')}</th>
                </tr>
              </thead>
              <tbody>
                {visibleMovements.map((m) => (
                  <tr key={m.id} className="border-b border-slate-50">
                    <td className="px-2 py-2 text-slate-500 whitespace-nowrap">
                      {fmtDate(lang, m.created_at)}
                    </td>
                    <td className="px-2 py-2 text-slate-500 font-medium" dir="ltr">
                      {m.product_id &&
                        (products.find((p) => p.id === m.product_id)?.product_code ?? '—')}
                    </td>
                    <td className="px-2 py-2">
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${
                          m.movement_type === 'stock_in'
                            ? 'bg-emerald-50 text-emerald-700'
                            : m.movement_type === 'sale'
                              ? 'bg-sky-50 text-sky-700'
                              : m.movement_type === 'sale_return'
                                ? 'bg-amber-50 text-amber-700'
                                : m.movement_type === 'adjustment_loss'
                                  ? 'bg-rose-100 text-rose-800'
                                  : 'bg-teal-100 text-teal-800'
                        }`}
                      >
                        {m.movement_type === 'stock_in'
                          ? t('stockIn')
                          : m.movement_type === 'sale'
                            ? t('sale')
                            : m.movement_type === 'sale_return'
                              ? t('saleReturn')
                              : m.movement_type === 'adjustment_loss'
                                ? t('adjustmentLoss')
                                : t('adjustmentSurplus')}
                      </span>
                    </td>
                    <td className="px-2 py-2 text-slate-700" dir="ltr">
                      {m.packs > 0 && `${m.packs}×${t('packsCount')} `}
                      {m.units > 0 && `${m.units}×${t('unitsSold')}`}
                    </td>
                    <td className="px-2 py-2 text-slate-600">
                      {customerLabel(m.customer_id) || m.note}
                    </td>
                    <td className="px-2 py-2 text-slate-500" dir="ltr">
                      {m.invoice_number
                        ? `INV-${String(m.invoice_number).padStart(3, '0')}`
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Modal>
    </div>
  );
}

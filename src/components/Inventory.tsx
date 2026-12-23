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
} from './ui';
import { t as T, fmtMoney, fmtDate, fmtNumber } from '../lib/i18n';
import { downloadCsv } from '../lib/helpers';
import { friendlyError } from '../lib/supabase';
import { insertProduct, updateProduct, deleteProduct, restock, nextProductCode } from '../lib/api';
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

  const visibleMovements = logProductId
    ? movements.filter((m) => m.product_id === logProductId)
    : movements;
  const logProduct = logProductId
    ? products.find((p) => p.id === logProductId) ?? null
    : null;

  const lowStock = products.filter((p) => p.min_stock_units > 0 && p.stock_units <= p.min_stock_units);
  const q = search.trim().toLowerCase();
  const filteredProducts = q
    ? products.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          String(p.product_code ?? '').includes(q),
      )
    : products;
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
    const unitsPerPack = Math.max(1, Math.floor(Number(form.units_per_pack) || 1));
    const codeNum = form.product_code.trim() === '' ? null : Math.floor(Number(form.product_code));
    if (form.product_code.trim() !== '' && (codeNum == null || Number.isNaN(codeNum) || codeNum < 0)) {
      setError(t('required'));
      return;
    }
    const values = {
      product_code: codeNum,
      name: form.name.trim(),
      pack_type: form.pack_type.trim(),
      units_per_pack: unitsPerPack,
      size_value: Number(form.size_value) || 0,
      size_unit: form.size_unit,
      cost_price: Math.max(0, Number(form.cost_price) || 0),
      regular_price: Math.max(0, Number(form.regular_price) || 0),
      warehouse_price: Math.max(0, Number(form.warehouse_price) || 0),
      stock_units:
        Math.max(0, Math.floor(Number(form.stock_packs) || 0)) * unitsPerPack +
        Math.max(0, Math.floor(Number(form.stock_loose) || 0)),
      min_stock_units: Math.max(0, Math.floor(Number(form.min_stock_units) || 0)),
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
          <div className="px-5 pt-4">
            <SearchInput value={search} onChange={setSearch} placeholder={t('searchPlaceholderProducts')} />
          </div>
        )}
        {filteredProducts.length === 0 ? (
          <EmptyState
            icon={<Package className="w-10 h-10" />}
            text={products.length > 0 ? t('noResults') : t('noProducts')}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-slate-500 border-b border-slate-100">
                  <th className="text-start px-4 py-3 font-medium">{t('productCode')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('productName')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('packType')}</th>
                  {isAdmin && <th className="text-start px-4 py-3 font-medium">{t('unitCost')}</th>}
                  <th className="text-start px-4 py-3 font-medium">{t('regularPrice')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('warehousePrice')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('stockDisplay')}</th>
                  <th className="text-start px-4 py-3 font-medium">{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {filteredProducts.map((p) => {
                  const isLow = p.min_stock_units > 0 && p.stock_units <= p.min_stock_units;
                  return (
                    <tr
                      key={p.id}
                      className={`border-b border-slate-50 transition ${isLow ? 'bg-rose-50/70' : 'hover:bg-slate-50/60'}`}
                    >
                      <td className="px-4 py-3.5 text-slate-500 font-medium" dir="ltr">
                        {p.product_code ?? '—'}
                      </td>
                      <td className="px-4 py-3.5">
                        <p className="font-medium text-slate-800">{p.name}</p>
                        {p.size_value > 0 && (
                          <p className="text-xs text-slate-400" dir="ltr">
                            {p.size_value} {p.size_unit}
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3.5 text-slate-600">
                        {p.pack_type || '—'}
                        <span className="block text-xs text-slate-400" dir="ltr">
                          {fmtNumber(lang, p.units_per_pack)}× / {t('packType')}
                        </span>
                      </td>
                      {isAdmin && (
                        <td className="px-4 py-3.5 text-slate-600">
                          {fmtMoney(lang, p.cost_price ?? 0)}
                          <span className="block text-xs text-slate-400" dir="ltr">
                            {fmtMoney(lang, (p.cost_price ?? 0) * p.units_per_pack)} / {t('fullPack')}
                          </span>
                        </td>
                      )}
                      <td className="px-4 py-3.5 text-slate-700">
                        {fmtMoney(lang, p.regular_price)}
                        <span className="block text-xs text-slate-400" dir="ltr">
                          {fmtMoney(lang, p.regular_price * p.units_per_pack)} / {t('fullPack')}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 text-slate-700">
                        {fmtMoney(lang, p.warehouse_price)}
                        <span className="block text-xs text-slate-400" dir="ltr">
                          {fmtMoney(lang, p.warehouse_price * p.units_per_pack)} / {t('fullPack')}
                        </span>
                      </td>
                      <td className="px-4 py-3.5">
                        <span
                          className={`inline-flex flex-col rounded-lg px-2.5 py-1 text-xs font-medium ${
                            isLow
                              ? 'bg-rose-100 text-rose-700'
                              : p.stock_units > 0
                                ? 'bg-emerald-50 text-emerald-700'
                                : 'bg-slate-100 text-slate-500'
                          }`}
                        >
                          <span dir="ltr">
                            {Math.floor(p.stock_units / p.units_per_pack)} {t('packsCount')} +{' '}
                            {p.stock_units % p.units_per_pack} {t('unitsSold')}
                          </span>
                          <span dir="ltr" className="text-[10px] opacity-75">
                            {fmtNumber(lang, p.stock_units)} {t('unitsSold')}
                          </span>
                          {isLow && <span className="font-bold">{t('lowStock')}</span>}
                        </span>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="flex items-center gap-1">
                          <button
                            onClick={() => {
                              setLogProductId(p.id);
                              setShowLog(true);
                            }}
                            className="p-2 rounded-lg text-teal-600 hover:bg-teal-50 transition"
                            aria-label={t('stockCard')}
                            title={t('stockCard')}
                          >
                            <ClipboardList className="w-4 h-4" />
                          </button>
                          {isAdmin && (
                            <>
                              <button
                                onClick={() => {
                                  setRestockFor(p);
                                  setRestockPacks('');
                                  setRestockUnits('');
                                  setRestockNote('');
                                  setRestockError('');
                                }}
                                className="p-2 rounded-lg text-emerald-600 hover:bg-emerald-50 transition"
                                aria-label={t('restock')}
                                title={t('restock')}
                              >
                                <PackagePlus className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => openEdit(p)}
                                className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 transition"
                                aria-label={t('editProduct')}
                              >
                                <Pencil className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => remove(p)}
                                className="p-2 rounded-lg text-rose-500 hover:bg-rose-50 transition"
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
              <input
                className={inputClass}
                type="number"
                min="0"
                value={form.cost_price}
                onChange={(e) => setForm({ ...form, cost_price: e.target.value })}
              />
            </Field>
            <Field label={`${t('regularPrice')} (UGX)`}>
              <input
                className={inputClass}
                type="number"
                min="0"
                value={form.regular_price}
                onChange={(e) => setForm({ ...form, regular_price: e.target.value })}
              />
            </Field>
            <Field label={`${t('warehousePrice')} (UGX)`}>
              <input
                className={inputClass}
                type="number"
                min="0"
                value={form.warehouse_price}
                onChange={(e) => setForm({ ...form, warehouse_price: e.target.value })}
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
        open={showLog}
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
          <div className="overflow-x-auto -mx-2">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-slate-500 border-b border-slate-100">
                  <th className="text-start px-2 py-2 font-medium">{t('date')}</th>
                  <th className="text-start px-2 py-2 font-medium">{t('productCode')}</th>
                  <th className="text-start px-2 py-2 font-medium">{t('movementType')}</th>
                  <th className="text-start px-2 py-2 font-medium">{t('quantity')}</th>
                  <th className="text-start px-2 py-2 font-medium">{t('linkedCustomer')}</th>
                  <th className="text-start px-2 py-2 font-medium">{t('invoiceNo')}</th>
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
                        className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                          m.movement_type === 'stock_in'
                            ? 'bg-emerald-50 text-emerald-700'
                            : m.movement_type === 'sale'
                              ? 'bg-sky-50 text-sky-700'
                              : 'bg-amber-50 text-amber-700'
                        }`}
                      >
                        {m.movement_type === 'stock_in'
                          ? t('stockIn')
                          : m.movement_type === 'sale'
                            ? t('sale')
                            : t('saleReturn')}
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

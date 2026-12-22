import { useEffect, useState } from 'react';
import {
  Users as UsersIcon,
  Plus,
  Trash2,
  Pencil,
  ShieldCheck,
  Shield,
  Eye,
  EyeOff,
  Building2,
  CheckCircle2,
  RotateCcw,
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
} from './ui';
import { t as T, fmtDate } from '../lib/i18n';
import { friendlyError } from '../lib/supabase';
import {
  createUser,
  updateUser,
  deleteUser,
  updateCompanySettings,
  resetBusinessData,
} from '../lib/api';
import type { AppUser, CompanySettings, Lang, Role } from '../lib/types';

interface Props {
  lang: Lang;
  users: (AppUser & { created_at: string })[];
  currentUser: AppUser;
  settings: CompanySettings | null;
  onSettingsSaved: (s: CompanySettings) => void;
  onCurrentUserUpdated: (u: AppUser) => void;
  onDataReset: () => Promise<void>;
  reload: () => Promise<void>;
}

export default function Users({
  lang,
  users,
  currentUser,
  settings,
  onSettingsSaved,
  onCurrentUserUpdated,
  onDataReset,
  reload,
}: Props) {
  const t = (k: Parameters<typeof T>[1]) => T(lang, k);

  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [originalUsername, setOriginalUsername] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [role, setRole] = useState<Role>('cashier');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [companyForm, setCompanyForm] = useState({
    name_ar: settings?.name_ar ?? '',
    name_en: settings?.name_en ?? '',
    address: settings?.address ?? '',
    phone1: settings?.phone1 ?? '',
    phone2: settings?.phone2 ?? '',
    footer_note: settings?.footer_note ?? '',
  });
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [settingsSaved, setSettingsSaved] = useState(false);

  const [resetIncludeCatalog, setResetIncludeCatalog] = useState(false);
  const [resetConfirm, setResetConfirm] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState('');
  const [resetDone, setResetDone] = useState(false);

  useEffect(() => {
    if (settings) {
      setCompanyForm({
        name_ar: settings.name_ar ?? '',
        name_en: settings.name_en ?? '',
        address: settings.address ?? '',
        phone1: settings.phone1 ?? '',
        phone2: settings.phone2 ?? '',
        footer_note: settings.footer_note ?? '',
      });
    }
  }, [settings]);

  const usernameChanged =
    !!editingId && username.trim().toLowerCase() !== originalUsername.trim().toLowerCase();

  const openAdd = () => {
    setEditingId(null);
    setOriginalUsername('');
    setUsername('');
    setPassword('');
    setShowPassword(false);
    setRole('cashier');
    setError('');
    setShowForm(true);
  };

  const openEdit = (u: AppUser) => {
    setEditingId(u.id);
    setOriginalUsername(u.username);
    setUsername(u.username);
    setPassword('');
    setShowPassword(false);
    setRole(u.role);
    setError('');
    setShowForm(true);
  };

  const save = async () => {
    setError('');
    const normalized = username.trim().toLowerCase();
    if (!normalized || (!editingId && !password)) {
      setError(t('required'));
      return;
    }
    if (usernameChanged && !password) {
      setError(t('renamePasswordWarning'));
      return;
    }
    setBusy(true);
    try {
      if (editingId) {
        await updateUser(currentUser.username, editingId, normalized, password || null, role);
        if (editingId === currentUser.id) {
          onCurrentUserUpdated({ id: editingId, username: normalized, role });
        }
      } else {
        await createUser(currentUser.username, normalized, password, role);
      }
      setShowForm(false);
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (u: AppUser) => {
    if (!confirm(`${t('confirmDelete')} (${u.username})`)) return;
    setError('');
    try {
      await deleteUser(currentUser.username, u.id);
      await reload();
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    }
  };

  const saveCompany = async () => {
    setSettingsError('');
    setSettingsSaved(false);
    setSettingsBusy(true);
    try {
      const payload = {
        name_ar: companyForm.name_ar.trim(),
        name_en: companyForm.name_en.trim(),
        address: companyForm.address.trim(),
        phone1: companyForm.phone1.trim(),
        phone2: companyForm.phone2.trim(),
        footer_note: companyForm.footer_note.trim(),
      };
      await updateCompanySettings(currentUser.username, payload);
      onSettingsSaved({ id: 1, ...payload });
      setSettingsSaved(true);
      setTimeout(() => setSettingsSaved(false), 3000);
    } catch (e) {
      setSettingsError(friendlyError((e as Error).message, lang));
    } finally {
      setSettingsBusy(false);
    }
  };

  const doResetData = async () => {
    setResetError('');
    setResetDone(false);
    if (resetConfirm.trim().toUpperCase() !== 'RESET') {
      setResetError(t('resetConfirmPrompt'));
      return;
    }
    setResetBusy(true);
    try {
      await resetBusinessData(currentUser.username, resetIncludeCatalog);
      setResetConfirm('');
      setResetDone(true);
      await onDataReset();
      setTimeout(() => setResetDone(false), 4000);
    } catch (e) {
      setResetError(friendlyError((e as Error).message, lang));
    } finally {
      setResetBusy(false);
    }
  };

  const passwordField = (
    label: string,
    value: string,
    onChange: (v: string) => void,
    visible: boolean,
    toggle: () => void,
  ) => (
    <Field label={label}>
      <div className="relative">
        <input
          className={`${inputClass} pe-11`}
          dir="ltr"
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <button
          type="button"
          onClick={toggle}
          className="absolute top-1/2 -translate-y-1/2 end-2.5 p-1.5 rounded-md text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition"
          aria-label={visible ? t('hidePassword') : t('showPassword')}
        >
          {visible ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
        </button>
      </div>
    </Field>
  );

  const roleField = (value: Role, onChange: (r: Role) => void) => (
    <Field label={t('role')}>
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => onChange('cashier')}
          className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
            value === 'cashier'
              ? 'border-teal-500 bg-teal-50 text-teal-700'
              : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
          }`}
        >
          <Shield className="w-4 h-4" />
          {t('roleCashier')}
        </button>
        <button
          type="button"
          onClick={() => onChange('admin')}
          className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
            value === 'admin'
              ? 'border-amber-500 bg-amber-50 text-amber-700'
              : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
          }`}
        >
          <ShieldCheck className="w-4 h-4" />
          {t('roleAdmin')}
        </button>
      </div>
    </Field>
  );

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader
          title={t('usersList')}
          icon={<UsersIcon className="w-5 h-5 text-teal-600" />}
          action={
            <Button onClick={openAdd}>
              <Plus className="w-4 h-4" />
              {t('addUser')}
            </Button>
          }
        />
        {error && !showForm && (
          <div className="px-5 pt-4">
            <ErrorBanner message={error} />
          </div>
        )}
        {users.length === 0 ? (
          <EmptyState icon={<UsersIcon className="w-10 h-10" />} text={t('noUsers')} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-slate-500 border-b border-slate-100">
                  <th className="text-start px-5 py-3 font-medium">{t('username')}</th>
                  <th className="text-start px-5 py-3 font-medium">{t('role')}</th>
                  <th className="text-start px-5 py-3 font-medium">{t('date')}</th>
                  <th className="text-start px-5 py-3 font-medium">{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id} className="border-b border-slate-50 hover:bg-slate-50/60 transition">
                    <td className="px-5 py-3.5">
                      <span className="font-medium text-slate-800">{u.username}</span>
                      {u.username === currentUser.username && (
                        <span className="ms-2 rounded-full bg-teal-50 text-teal-700 px-2 py-0.5 text-xs">
                          {t('you')}
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-3.5">
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium ${
                          u.role === 'admin'
                            ? 'bg-amber-50 text-amber-700'
                            : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {u.role === 'admin' ? (
                          <ShieldCheck className="w-3.5 h-3.5" />
                        ) : (
                          <Shield className="w-3.5 h-3.5" />
                        )}
                        {u.role === 'admin' ? t('roleAdmin') : t('roleCashier')}
                      </span>
                    </td>
                    <td className="px-5 py-3.5 text-slate-500 whitespace-nowrap">
                      {fmtDate(lang, u.created_at)}
                    </td>
                    <td className="px-5 py-3.5">
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => openEdit(u)}
                          className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 transition"
                          aria-label={t('editUser')}
                        >
                          <Pencil className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() => remove(u)}
                          className="p-2 rounded-lg text-rose-500 hover:bg-rose-50 transition"
                          aria-label={t('deleteUser')}
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card>
        <CardHeader
          title={t('companySettings')}
          icon={<Building2 className="w-5 h-5 text-teal-600" />}
        />
        <div className="p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t('companyNameAr')}>
              <input
                className={inputClass}
                value={companyForm.name_ar}
                onChange={(e) => setCompanyForm({ ...companyForm, name_ar: e.target.value })}
              />
            </Field>
            <Field label={t('companyNameEn')}>
              <input
                className={inputClass}
                dir="ltr"
                value={companyForm.name_en}
                onChange={(e) => setCompanyForm({ ...companyForm, name_en: e.target.value })}
              />
            </Field>
          </div>
          <Field label={t('companyAddress')}>
            <input
              className={inputClass}
              value={companyForm.address}
              onChange={(e) => setCompanyForm({ ...companyForm, address: e.target.value })}
            />
          </Field>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label={t('companyPhone1')}>
              <input
                className={inputClass}
                dir="ltr"
                value={companyForm.phone1}
                onChange={(e) => setCompanyForm({ ...companyForm, phone1: e.target.value })}
              />
            </Field>
            <Field label={t('companyPhone2')}>
              <input
                className={inputClass}
                dir="ltr"
                value={companyForm.phone2}
                onChange={(e) => setCompanyForm({ ...companyForm, phone2: e.target.value })}
              />
            </Field>
          </div>
          <Field label={t('footerNote')}>
            <input
              className={inputClass}
              value={companyForm.footer_note}
              onChange={(e) => setCompanyForm({ ...companyForm, footer_note: e.target.value })}
            />
          </Field>
          {settingsError && <ErrorBanner message={settingsError} />}
          {settingsSaved && (
            <div className="rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 px-4 py-3 text-sm flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              {t('settingsSaved')}
            </div>
          )}
          <div className="flex justify-end">
            <Button onClick={saveCompany} disabled={settingsBusy}>
              {t('save')}
            </Button>
          </div>
        </div>
      </Card>

      <Card className="border-rose-200">
        <CardHeader
          title={t('resetDataTitle')}
          icon={<RotateCcw className="w-5 h-5 text-rose-600" />}
        />
        <div className="p-5 space-y-4">
          <p className="text-sm text-slate-600">{t('resetDataDesc')}</p>
          <div className="space-y-2">
            <label className="flex items-center gap-2.5 text-sm text-slate-700 cursor-pointer">
              <input
                type="radio"
                name="resetMode"
                checked={!resetIncludeCatalog}
                onChange={() => setResetIncludeCatalog(false)}
              />
              <span>{t('resetTransactionsOnly')}</span>
            </label>
            <label className="flex items-center gap-2.5 text-sm text-rose-700 font-medium cursor-pointer">
              <input
                type="radio"
                name="resetMode"
                checked={resetIncludeCatalog}
                onChange={() => setResetIncludeCatalog(true)}
              />
              <span>{t('resetEverything')}</span>
            </label>
          </div>
          <Field label={t('resetConfirmPrompt')}>
            <input
              className={inputClass}
              dir="ltr"
              placeholder="RESET"
              value={resetConfirm}
              onChange={(e) => setResetConfirm(e.target.value)}
            />
          </Field>
          {resetError && <ErrorBanner message={resetError} />}
          {resetDone && (
            <div className="rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 px-4 py-3 text-sm flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              {t('resetDone')}
            </div>
          )}
          <div className="flex justify-end">
            <Button
              variant="danger"
              onClick={doResetData}
              disabled={resetBusy || resetConfirm.trim().toUpperCase() !== 'RESET'}
            >
              <RotateCcw className="w-4 h-4" />
              {t('resetButton')}
            </Button>
          </div>
        </div>
      </Card>

      <Modal
        open={showForm}
        onClose={() => setShowForm(false)}
        title={editingId ? t('editUser') : t('addUser')}
      >
        <div className="space-y-4">
          <Field label={t('username')}>
            <input
              className={inputClass}
              dir="ltr"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </Field>
          {usernameChanged && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-3 py-2 text-xs">
              {t('renamePasswordWarning')}
            </div>
          )}
          {passwordField(
            editingId ? t('newPassword') : t('password'),
            password,
            setPassword,
            showPassword,
            () => setShowPassword((v) => !v),
          )}
          {roleField(role, setRole)}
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
    </div>
  );
}

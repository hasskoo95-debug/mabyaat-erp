import { useState } from 'react';
import { ShoppingCart, Lock, UserCircle, Eye, EyeOff, Languages } from 'lucide-react';
import { Button, Field, inputClass, ErrorBanner } from './ui';
import { t as T } from '../lib/i18n';
import type { Lang, SessionUser } from '../lib/types';
import { login } from '../lib/api';
import { friendlyError } from '../lib/supabase';

export default function Login({
  lang,
  setLang,
  onLogin,
}: {
  lang: Lang;
  setLang: (l: Lang) => void;
  onLogin: (user: SessionUser) => void;
}) {
  const t = (k: Parameters<typeof T>[1]) => T(lang, k);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const user = await login(username, password);
      onLogin(user);
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="min-h-screen flex items-center justify-center bg-slate-900 p-4"
      dir={lang === 'ar' ? 'rtl' : 'ltr'}
    >
      <div className="absolute top-5 end-5">
        <button
          onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}
          className="flex items-center gap-2 rounded-lg bg-white/10 hover:bg-white/20 px-4 py-2.5 text-sm font-medium text-white transition"
        >
          <Languages className="w-4 h-4" />
          <span>{lang === 'ar' ? 'English' : 'العربية'}</span>
        </button>
      </div>

      <div className="w-full max-w-sm">
        <div className="bg-white rounded-3xl shadow-2xl p-8">
          <div className="flex flex-col items-center gap-3 mb-8">
            <div className="w-14 h-14 rounded-2xl bg-teal-600 flex items-center justify-center">
              <ShoppingCart className="w-7 h-7 text-white" />
            </div>
            <h1 className="text-2xl font-bold text-slate-900">{t('appName')}</h1>
          </div>

          <div className="space-y-4">
            <Field label={t('username')}>
              <div className="relative">
                <UserCircle className="absolute top-1/2 -translate-y-1/2 start-3 w-5 h-5 text-slate-400" />
                <input
                  className={`${inputClass} ps-10`}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && submit()}
                  autoFocus
                />
              </div>
            </Field>
            <Field label={t('password')}>
              <div className="relative">
                <Lock className="absolute top-1/2 -translate-y-1/2 start-3 w-5 h-5 text-slate-400 pointer-events-none" />
                <input
                  className={`${inputClass} ps-10 pe-11`}
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && submit()}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute top-1/2 -translate-y-1/2 end-2.5 p-1.5 rounded-md text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition"
                  aria-label={showPassword ? t('hidePassword') : t('showPassword')}
                >
                  {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>
            </Field>
            {error && <ErrorBanner message={error} />}
            <Button onClick={submit} disabled={busy} className="w-full !py-3 text-base">
              {t('loginButton')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ShoppingCart,
  Boxes,
  Users as UsersIcon,
  ReceiptText,
  Landmark,
  FileBarChart,
  ShieldCheck,
  LogOut,
  Languages,
  RefreshCw,
  Download,
  WifiOff,
  CloudUpload,
  Sparkles,
} from 'lucide-react';
import Login from './components/Login';
import Dashboard from './components/Dashboard';
import Inventory from './components/Inventory';
import Customers from './components/Customers';
import Invoices from './components/Invoices';
import Ledger from './components/Ledger';
import Reports from './components/Reports';
import Users from './components/Users';
import { Spinner, ErrorBanner, Button } from './components/ui';
import { t as T } from './lib/i18n';
import {
  fetchAll,
  listUsers,
  checkSession,
  logoutSession,
  fetchCompanySettings,
  syncOfflineQueue,
} from './lib/api';
import {
  getOfflineQueue,
  isNetworkError,
  loadOfflineCache,
  saveOfflineCache,
} from './lib/offline';
import { downloadJson, todayISO } from './lib/helpers';
import { friendlyError, supabase } from './lib/supabase';
import type { AppUser, CompanySettings, Lang, SessionUser, TabKey } from './lib/types';

const LANG_KEY = 'mabyaat_lang';
const SESSION_KEY = 'mabyaat_session_user';
const CACHE_DATA_KEY = 'erp_data_v1';
const CACHE_SETTINGS_KEY = 'erp_settings_v1';

type ErpData = Awaited<ReturnType<typeof fetchAll>>;

function readStoredSession(): SessionUser | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SessionUser;
    return parsed?.id && parsed?.username && parsed?.session_token ? parsed : null;
  } catch {
    return null;
  }
}

export default function App() {
  const [lang, setLang] = useState<Lang>(() => {
    const saved = localStorage.getItem(LANG_KEY);
    return saved === 'en' ? 'en' : 'ar';
  });
  const [user, setUser] = useState<SessionUser | null>(() => readStoredSession());
  const [tab, setTab] = useState<TabKey>('dashboard');
  const [data, setData] = useState<ErpData | null>(null);
  const [users, setUsers] = useState<(AppUser & { created_at: string })[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [settings, setSettings] = useState<CompanySettings | null>(null);
  const [isOnline, setIsOnline] = useState(() => navigator.onLine);
  const [pendingCount, setPendingCount] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [liveConnected, setLiveConnected] = useState(false);
  const [updateState, setUpdateState] = useState<{
    status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error';
    version?: string;
    percent?: number;
  }>({ status: 'idle' });
  const reloadTimerRef = useRef<number | null>(null);

  const t = (k: Parameters<typeof T>[1]) => T(lang, k);
  const isAdmin = user?.role === 'admin';

  const refreshPendingCount = useCallback(async () => {
    const q = await getOfflineQueue();
    setPendingCount(q.length);
  }, []);

  useEffect(() => {
    void refreshPendingCount();
  }, [refreshPendingCount]);

  useEffect(() => {
    const desktop = window.mabyaatDesktop;
    if (!desktop?.onUpdateStatus) return;
    return desktop.onUpdateStatus((payload) => {
      setUpdateState({
        status: payload.status,
        version: payload.version,
        percent: payload.percent,
      });
    });
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    localStorage.setItem(LANG_KEY, lang);
  }, [lang]);

  useEffect(() => {
    if (!user || settings) return;
    if (navigator.onLine) {
      fetchCompanySettings()
        .then((s) => {
          setSettings(s);
          void saveOfflineCache(CACHE_SETTINGS_KEY, s);
        })
        .catch(async () => {
          const cached = await loadOfflineCache<CompanySettings>(CACHE_SETTINGS_KEY);
          if (cached) setSettings(cached);
        });
    } else {
      void loadOfflineCache<CompanySettings>(CACHE_SETTINGS_KEY).then((cached) => {
        if (cached) setSettings(cached);
      });
    }
  }, [user, settings]);

  // Verify single/dual active session without kicking out on transient offline states
  const verifySession = useCallback(async () => {
    if (!user || !navigator.onLine) return;
    const ok = await checkSession(user.username, user.session_token);
    if (!ok) {
      localStorage.removeItem(SESSION_KEY);
      setUser(null);
      setData(null);
      setUsers([]);
      setTab('dashboard');
      alert(T(lang, 'sessionTakenOver'));
    }
  }, [user, lang]);

  useEffect(() => {
    if (!user) return;
    const interval = setInterval(() => {
      void verifySession();
    }, 10000);
    const onPop = () => {
      void verifySession();
    };
    window.addEventListener('popstate', onPop);
    return () => {
      clearInterval(interval);
      window.removeEventListener('popstate', onPop);
    };
  }, [user, verifySession]);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      if (!navigator.onLine) {
        const cached = await loadOfflineCache<ErpData>(CACHE_DATA_KEY);
        if (cached) {
          setData(cached);
          setError('');
          return;
        }
      }
      const next = await fetchAll();
      setData(next);
      setError('');
      void saveOfflineCache(CACHE_DATA_KEY, next);
    } catch (e) {
      if (isNetworkError(e)) {
        const cached = await loadOfflineCache<ErpData>(CACHE_DATA_KEY);
        if (cached) {
          setData(cached);
          setError('');
          return;
        }
      }
      setError(friendlyError((e as Error).message, lang));
    } finally {
      setLoading(false);
    }
  }, [lang]);

  const runSync = useCallback(async () => {
    if (!navigator.onLine || syncing) return;
    setSyncing(true);
    try {
      const { synced } = await syncOfflineQueue();
      await refreshPendingCount();
      if (synced > 0) {
        await reload();
      }
    } finally {
      setSyncing(false);
    }
  }, [syncing, refreshPendingCount, reload]);

  useEffect(() => {
    const onOnline = () => {
      setIsOnline(true);
      void runSync();
    };
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [runSync]);

  // Auto-sync queued offline operations when signed in & online
  useEffect(() => {
    if (user && isOnline && pendingCount > 0) {
      void runSync();
    }
  }, [user, isOnline, pendingCount, runSync]);

  // Supabase Realtime: live updates across devices (PC + Phone)
  useEffect(() => {
    if (!user) {
      setLiveConnected(false);
      return;
    }

    const scheduleReload = () => {
      if (reloadTimerRef.current) window.clearTimeout(reloadTimerRef.current);
      reloadTimerRef.current = window.setTimeout(() => {
        void reload();
      }, 450);
    };

    const channel = supabase
      .channel('mabyaat-erp-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'products' }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'customers' }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'invoices' }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'invoice_items' }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stock_movements' }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'collection_receipts' }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'ledger_entries' }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'day_closes' }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'company_settings' }, () => {
        fetchCompanySettings()
          .then((s) => {
            setSettings(s);
            void saveOfflineCache(CACHE_SETTINGS_KEY, s);
          })
          .catch(() => {});
      })
      .subscribe((status) => {
        setLiveConnected(status === 'SUBSCRIBED');
      });

    return () => {
      if (reloadTimerRef.current) window.clearTimeout(reloadTimerRef.current);
      void supabase.removeChannel(channel);
      setLiveConnected(false);
    };
  }, [user, reload]);

  const handleTabChange = (nextTab: TabKey) => {
    setTab(nextTab);
    void verifySession();
  };

  const reloadUsers = useCallback(async () => {
    if (!user || !navigator.onLine) return;
    try {
      setUsers(await listUsers(user.username));
    } catch (e) {
      setError(friendlyError((e as Error).message, lang));
    }
  }, [user, lang]);

  useEffect(() => {
    if (user && !data) {
      void reload();
      if (user.role === 'admin') void reloadUsers();
    }
  }, [user, data, reload, reloadUsers]);

  const onLogin = (u: SessionUser) => {
    localStorage.setItem(SESSION_KEY, JSON.stringify(u));
    setUser(u);
    setData(null);
  };

  const onLogout = () => {
    if (user && navigator.onLine) {
      void logoutSession(user.username, user.session_token);
    }
    localStorage.removeItem(SESSION_KEY);
    setUser(null);
    setData(null);
    setUsers([]);
    setTab('dashboard');
  };

  const onCurrentUserUpdated = (updated: AppUser) => {
    if (!user) return;
    const next: SessionUser = { ...user, ...updated };
    localStorage.setItem(SESSION_KEY, JSON.stringify(next));
    setUser(next);
  };

  const onDebtCollectedLocal = useCallback((customerId: string, amount: number) => {
    setData((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        customers: prev.customers.map((c) =>
          c.id === customerId
            ? { ...c, unpaid_debt: Math.max(0, Number(c.unpaid_debt) - amount) }
            : c,
        ),
      };
    });
  }, []);

  const exportBackup = () => {
    if (!data) return;
    downloadJson(`mabyaat-backup-${todayISO()}.json`, {
      exported_at: new Date().toISOString(),
      app: 'mabyaat-erp',
      settings,
      ...data,
    });
  };

  if (!user) {
    return <Login lang={lang} setLang={setLang} onLogin={onLogin} />;
  }

  const cashBalance =
    data?.ledger
      .filter((e) => e.account === 'cash')
      .reduce((s, e) => s + (e.entry_type === 'deposit' ? e.amount : -e.amount), 0) ?? 0;
  const momoBalance =
    data?.ledger
      .filter((e) => e.account === 'mobile_money')
      .reduce((s, e) => s + (e.entry_type === 'deposit' ? e.amount : -e.amount), 0) ?? 0;

  const tabs: { key: TabKey; label: string; icon: JSX.Element; adminOnly?: boolean }[] = [
    { key: 'dashboard', label: t('dashboard'), icon: <ShieldCheck className="w-4 h-4" /> },
    { key: 'inventory', label: t('inventory'), icon: <Boxes className="w-4 h-4" /> },
    { key: 'customers', label: t('customers'), icon: <UsersIcon className="w-4 h-4" /> },
    { key: 'invoices', label: t('invoices'), icon: <ReceiptText className="w-4 h-4" /> },
    { key: 'ledger', label: t('ledger'), icon: <Landmark className="w-4 h-4" /> },
    { key: 'reports', label: t('reports'), icon: <FileBarChart className="w-4 h-4" /> },
    { key: 'users', label: t('users'), icon: <UsersIcon className="w-4 h-4" />, adminOnly: true },
  ];

  const visibleTabs = tabs.filter((x) => !x.adminOnly || isAdmin);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <header className="bg-white border-b border-slate-200 print:hidden">
        <div className="max-w-7xl mx-auto px-4 sm:px-6">
          <div className="flex items-center justify-between h-16 gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-teal-600 flex items-center justify-center shrink-0">
                <ShoppingCart className="w-5 h-5 text-white" />
              </div>
              <span className="font-bold text-lg text-slate-900 truncate">{t('appName')}</span>
              {liveConnected && isOnline && (
                <span className="hidden md:inline-flex items-center gap-1.5 rounded-full bg-emerald-50 text-emerald-700 px-2.5 py-0.5 text-xs font-medium">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                  {t('realtimeLive')}
                </span>
              )}
              {pendingCount > 0 && (
                <button
                  onClick={() => void runSync()}
                  disabled={!isOnline || syncing}
                  className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 text-amber-800 px-2.5 py-1 text-xs font-semibold hover:bg-amber-200 transition disabled:opacity-60"
                >
                  <CloudUpload className="w-3.5 h-3.5" />
                  <span>
                    {syncing ? t('syncing') : `${pendingCount} ${t('pendingSync')}`}
                  </span>
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {window.mabyaatDesktop?.isDesktop && (
                <button
                  onClick={() => void window.mabyaatDesktop?.checkForUpdates?.()}
                  className="p-2.5 rounded-lg text-slate-500 hover:bg-slate-100 transition"
                  aria-label={t('checkForUpdates')}
                  title={t('checkForUpdates')}
                >
                  <Sparkles className="w-5 h-5" />
                </button>
              )}
              {isAdmin && data && (
                <button
                  onClick={exportBackup}
                  className="p-2.5 rounded-lg text-slate-500 hover:bg-slate-100 transition"
                  aria-label={t('exportBackup')}
                  title={t('exportBackup')}
                >
                  <Download className="w-5 h-5" />
                </button>
              )}
              <button
                onClick={() => void reload()}
                className="p-2.5 rounded-lg text-slate-500 hover:bg-slate-100 transition"
                aria-label={t('refresh')}
                title={t('refresh')}
              >
                <RefreshCw className={`w-5 h-5 ${loading ? 'animate-spin' : ''}`} />
              </button>
              <button
                onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}
                className="flex items-center gap-2 rounded-lg border border-slate-300 hover:bg-slate-50 px-3 py-2 text-sm font-medium text-slate-700 transition"
              >
                <Languages className="w-4 h-4" />
                <span>{lang === 'ar' ? 'English' : 'العربية'}</span>
              </button>
              <div className="hidden sm:flex flex-col items-end leading-tight">
                <span className="text-sm font-medium text-slate-800">{user.username}</span>
                <span className="text-xs text-slate-400">
                  {isAdmin ? t('roleAdmin') : t('roleCashier')}
                </span>
              </div>
              <button
                onClick={onLogout}
                className="flex items-center gap-2 rounded-lg text-rose-600 hover:bg-rose-50 px-3 py-2 text-sm font-medium transition"
              >
                <LogOut className="w-4 h-4" />
                <span className="hidden sm:inline">{t('logout')}</span>
              </button>
            </div>
          </div>
          <nav className="flex gap-1 overflow-x-auto -mb-px pb-1">
            {visibleTabs.map((x) => (
              <button
                key={x.key}
                onClick={() => handleTabChange(x.key)}
                className={`flex items-center gap-2 whitespace-nowrap px-4 py-2.5 text-sm font-medium rounded-t-lg border-b-2 transition ${
                  tab === x.key
                    ? 'border-teal-600 text-teal-700 bg-teal-50/50'
                    : 'border-transparent text-slate-500 hover:text-slate-800 hover:bg-slate-50'
                }`}
              >
                {x.icon}
                {x.label}
              </button>
            ))}
          </nav>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-6">
        {(updateState.status === 'downloading' || updateState.status === 'downloaded') && (
          <div className="mb-4 rounded-xl bg-teal-600 text-white px-4 py-3 text-sm flex flex-wrap items-center justify-between gap-3 shadow-sm print:hidden">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 shrink-0" />
              {updateState.status === 'downloading' ? (
                <span>
                  {t('updateDownloading')}
                  {updateState.version ? ` (${updateState.version})` : ''} —{' '}
                  {updateState.percent ?? 0}%
                </span>
              ) : (
                <span className="font-semibold">
                  {t('updateReady')}
                  {updateState.version ? ` (v${updateState.version})` : ''}
                </span>
              )}
            </div>
            {updateState.status === 'downloaded' && (
              <button
                onClick={() => void window.mabyaatDesktop?.installUpdate?.()}
                className="rounded-lg bg-white text-teal-700 hover:bg-teal-50 px-3 py-1.5 text-xs font-bold transition"
              >
                {t('updateRestartInstall')}
              </button>
            )}
          </div>
        )}
        {(!isOnline || pendingCount > 0) && (
          <div className="mb-4 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 px-4 py-3 text-sm flex flex-wrap items-center justify-between gap-3 print:hidden">
            <div className="flex items-center gap-2">
              <WifiOff className="w-4 h-4 shrink-0" />
              <span>
                {!isOnline ? t('offlineMode') : t('realtimeLive')}
                {pendingCount > 0 ? ` — ${pendingCount} ${t('pendingSync')}` : ''}
                {!isOnline && pendingCount === 0 ? ` — ${t('offlineBanner')}` : ''}
              </span>
            </div>
            {isOnline && pendingCount > 0 && (
              <Button variant="secondary" onClick={() => void runSync()} disabled={syncing}>
                <CloudUpload className="w-4 h-4" />
                {syncing ? t('syncing') : t('syncNow')}
              </Button>
            )}
          </div>
        )}
        {error && (
          <div className="mb-4 print:hidden">
            <ErrorBanner message={error} />
            <div className="mt-2">
              <Button variant="secondary" onClick={() => void reload()}>
                <RefreshCw className="w-4 h-4" />
                {t('refresh')}
              </Button>
            </div>
          </div>
        )}
        {!data ? (
          <Spinner />
        ) : (
          <>
            {tab === 'dashboard' && (
              <Dashboard
                lang={lang}
                products={data.products}
                customers={data.customers}
                invoices={data.invoices}
                cashBalance={cashBalance}
                momoBalance={momoBalance}
                isAdmin={isAdmin}
                goTo={setTab}
              />
            )}
            {tab === 'inventory' && (
              <Inventory
                lang={lang}
                products={data.products}
                movements={data.movements}
                customers={data.customers}
                currentUser={user}
                settings={settings}
                reload={reload}
              />
            )}
            {tab === 'customers' && (
              <Customers
                lang={lang}
                customers={data.customers}
                invoices={data.invoices}
                receipts={data.receipts}
                currentUser={user}
                settings={settings}
                reload={reload}
                onOfflineQueued={() => void refreshPendingCount()}
                onDebtCollectedLocal={onDebtCollectedLocal}
              />
            )}
            {tab === 'invoices' && (
              <Invoices
                lang={lang}
                products={data.products}
                customers={data.customers}
                invoices={data.invoices}
                currentUser={user}
                settings={settings}
                reload={reload}
                onOfflineQueued={() => void refreshPendingCount()}
                onDebtCollectedLocal={onDebtCollectedLocal}
              />
            )}
            {tab === 'ledger' && (
              <Ledger
                lang={lang}
                ledger={data.ledger}
                dayCloses={data.dayCloses}
                currentUser={user}
                settings={settings}
                reload={reload}
              />
            )}
            {tab === 'reports' && (
              <Reports
                lang={lang}
                invoices={data.invoices}
                ledger={data.ledger}
                movements={data.movements}
                products={data.products}
                settings={settings}
                isAdmin={isAdmin}
              />
            )}
            {tab === 'users' && isAdmin && (
              <Users
                lang={lang}
                users={users}
                currentUser={user}
                settings={settings}
                onSettingsSaved={(s) => {
                  setSettings(s);
                  void saveOfflineCache(CACHE_SETTINGS_KEY, s);
                }}
                onCurrentUserUpdated={onCurrentUserUpdated}
                onDataReset={reload}
                reload={reloadUsers}
              />
            )}
          </>
        )}
      </main>
    </div>
  );
}

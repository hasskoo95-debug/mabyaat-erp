import type { ReactNode } from 'react';
import type { CompanySettings, Lang } from '../lib/types';
import { fmtDate } from '../lib/i18n';

export function companyLine(settings: CompanySettings | null, lang: Lang): string {
  if (!settings) return '';
  const name = lang === 'ar' ? settings.name_ar : settings.name_en;
  return name || settings.name_ar || settings.name_en || '';
}

export function DocumentHeader({
  lang,
  settings,
  titleAr,
  titleEn,
  docNumber,
}: {
  lang: Lang;
  settings: CompanySettings | null;
  titleAr: string;
  titleEn: string;
  docNumber: string;
}) {
  const name = companyLine(settings, lang);
  const title = lang === 'ar' ? titleAr : titleEn;
  return (
    <div className="border-b-2 border-slate-800 pb-3 mb-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-lg font-bold text-slate-900 leading-tight">
            {name || (lang === 'ar' ? 'مبيعات' : 'Mabyaat')}
          </p>
          {settings?.address && (
            <p className="text-xs text-slate-600 mt-0.5">{settings.address}</p>
          )}
          {(settings?.phone1 || settings?.phone2) && (
            <p className="text-xs text-slate-600 mt-0.5" dir="ltr">
              {[settings?.phone1, settings?.phone2].filter(Boolean).join(' · ')}
            </p>
          )}
        </div>
        <div className="text-end shrink-0">
          <p className="text-base font-bold text-slate-900">{title}</p>
          <p className="text-sm font-bold text-slate-700" dir="ltr">
            {docNumber}
          </p>
        </div>
      </div>
    </div>
  );
}

export function DocInfoRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex justify-between gap-3 py-1 border-b border-slate-100 last:border-0">
      <span className="text-slate-500 text-xs shrink-0">{label}</span>
      <span className="font-medium text-slate-800 text-xs text-end">{value}</span>
    </div>
  );
}

export function CustomerBox({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="border border-slate-300 rounded-md p-3">
      <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500 mb-1.5">{title}</p>
      <div className="space-y-0.5">{children}</div>
    </div>
  );
}

export function ItemsTable({
  headers,
  children,
}: {
  headers: string[];
  children: ReactNode;
}) {
  return (
    <div className="overflow-x-auto w-full">
      <table className="w-full border-collapse text-xs sm:text-sm">
        <thead>
          <tr className="bg-slate-100">
            {headers.map((h, i) => (
              <th
                key={i}
                className={`border border-slate-300 px-2 py-1.5 font-bold text-slate-800 whitespace-nowrap ${
                  i === 0 ? 'text-start' : 'text-center'
                }`}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function TotalsBox({ children }: { children: ReactNode }) {
  return (
    <div className="flex justify-end">
      <div className="w-full sm:w-72 border border-slate-300 rounded-md p-3 space-y-1">
        {children}
      </div>
    </div>
  );
}

export function SignatureRow({ labels }: { labels: [string, string] }) {
  return (
    <div className="grid grid-cols-2 gap-8 mt-10 pt-2">
      {labels.map((label, i) => (
        <div key={i} className="text-center">
          <div className="border-t border-slate-400 mt-8 pt-1">
            <p className="text-[10px] text-slate-500">{label}</p>
          </div>
        </div>
      ))}
    </div>
  );
}

export function DocumentFooter({
  lang,
  settings,
  dateISO,
  createdBy,
}: {
  lang: Lang;
  settings: CompanySettings | null;
  dateISO: string;
  createdBy: string;
}) {
  return (
    <div className="border-t border-slate-300 mt-4 pt-2 flex items-center justify-between gap-3">
      <p className="text-[10px] text-slate-500">
        {settings?.footer_note || (lang === 'ar' ? 'شكراً لتعاملكم معنا' : 'Thank you for your business')}
      </p>
      <p className="text-[10px] text-slate-500 whitespace-nowrap" dir="ltr">
        {fmtDate(lang, dateISO)} · {createdBy}
      </p>
    </div>
  );
}

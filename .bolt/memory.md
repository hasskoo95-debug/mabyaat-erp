# Project memory

## Product intent & audience

- Bilingual ERP app (**Mabyaat / مبيعات**) for **Web + Windows Desktop (Electron `.exe`)**.
- All money in **UGX**; no taxes in calculations or displays.
- Core workflow: Inventory → Invoices → Customers (debt & statements) → Account Ledger → Sales & Profit Reports, connected automatically via **Supabase Cloud**.
- Two roles: **Admin / Cashier**.

## Current architecture (updated 2026-12-22)

- **Frontend**: React 18 + TypeScript (strict) + Vite 7 (`base: './'` for Electron + Web) + Tailwind CSS + lucide-react.
- **Backend**: Supabase Postgres + RPCs (`supabase/migrations/`). Latest migration: `20261222150000_audit_fixes_and_hardening.sql`.
- **Desktop**: Electron wrapper (`electron/main.cjs`, `electron/preload.cjs`) packaged with `electron-builder` (NSIS installer for Windows x64 in `release/`).
- **Documents**: Unified `DocumentLayout.tsx` + `CollectPaymentModal.tsx` supporting company branding (`company_settings`), **A4** and **80mm thermal** receipt print modes, WhatsApp sharing, and CSV export.
- **Backups**: Admin JSON backup export in the header.
- **Key fixes completed**:
  - Wired `settings`, `onSettingsSaved`, and `onCurrentUserUpdated` props across `App`, `Users`, `Customers`, `Invoices`.
  - Added `company_settings` editor inside `Users.tsx`.
  - Added `cost_price` field/column in `Inventory.tsx` and Profit/COGS/Margin reports + Custom Date Range + Payment Method filter in `Reports.tsx`.
  - Fixed `partial` payment breakdown in `Reports.tsx` and `Customers.tsx`.
  - Added printable Customer Statement with running balance.
  - Fixed local timezone date helpers (`todayISO`, `monthISO`, `dayBounds`, `monthBounds`).
  - Fixed invoice printing to fetch the real saved invoice by ID from Supabase, and fixed WhatsApp recipient phone lookup.
  - Added pagination (`fetchAllPages`) to avoid Supabase's 1,000-row limit.
  - Hardened SQL migrations (dropped duplicate 6-arg `create_invoice`, added `SET search_path = public`, advisory locks for numbering, `app_logout`).
  - Warn/require password when renaming a username so SHA-256 salted login does not break.

## Security & roadmap notes

- Future hardening: migrate custom `app_users` login to **Supabase Auth** (JWT + per-user RLS policies) and change default `admin / 1234` credentials.
- Future modules if requested: Suppliers & Purchases, Categorized Expenses, Barcode scanner integration, Offline SQLite sync mode.

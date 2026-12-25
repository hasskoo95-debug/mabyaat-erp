export type Lang = 'ar' | 'en';
export type TabKey =
  | 'dashboard'
  | 'inventory'
  | 'customers'
  | 'invoices'
  | 'ledger'
  | 'reports'
  | 'users';

export type Role = 'admin' | 'cashier';
export type PriceTier = 'regular' | 'warehouse';
export type PaymentMethod = 'cash' | 'mobile_money' | 'credit' | 'partial';
export type AccountType = 'cash' | 'mobile_money';
export type EntryType = 'deposit' | 'withdrawal';
export type EntrySource = 'manual' | 'invoice' | 'debt_settlement' | 'refund';
export type LedgerCategory = 'operating_expense' | 'personal_withdrawal' | 'capital' | 'other';
export type MovementType =
  | 'stock_in'
  | 'sale'
  | 'sale_return'
  | 'adjustment_loss'
  | 'adjustment_surplus';
export type SizeUnit = 'ml' | 'L' | 'g' | 'kg';

export interface AppUser {
  id: string;
  username: string;
  role: Role;
}

export interface CompanySettings {
  id: number;
  name_ar: string;
  name_en: string;
  address: string;
  phone1: string;
  phone2: string;
  footer_note: string;
}

export interface Product {
  id: string;
  product_code: number | null;
  name: string;
  pack_type: string;
  units_per_pack: number;
  size_value: number;
  size_unit: string;
  cost_price: number;
  regular_price: number;
  warehouse_price: number;
  stock_units: number;
  min_stock_units: number;
  created_at: string;
}

export interface Customer {
  id: string;
  shop_name: string;
  name: string;
  phone: string;
  credit_limit: number;
  total_purchases: number;
  unpaid_debt: number;
  created_at: string;
}

export interface InvoiceItem {
  id?: string;
  invoice_id?: string;
  product_id: string;
  product_name: string;
  product_code: number | null;
  packs: number;
  units: number;
  total_units: number;
  returned_units?: number;
  tier: PriceTier;
  unit_price: number;
  cost_price: number;
  line_subtotal: number;
}

export interface Invoice {
  id: string;
  number: number;
  customer_id: string;
  customer_name: string;
  shop_name: string;
  payment_method: PaymentMethod;
  payment_reference: string;
  subtotal: number;
  discount_percent: number;
  discount_amount: number;
  total: number;
  paid_amount: number;
  paid_cash?: number;
  paid_momo?: number;
  created_by: string;
  returned_at: string | null;
  created_at: string;
  items?: InvoiceItem[];
}

export interface StockMovement {
  id: string;
  product_id: string;
  movement_type: MovementType;
  packs: number;
  units: number;
  quantity_units: number;
  unit_cost?: number;
  total_cost?: number;
  note: string;
  customer_id: string | null;
  invoice_id: string | null;
  invoice_number: number | null;
  created_by: string;
  created_at: string;
}

export interface CollectionReceipt {
  id: string;
  number: number;
  customer_id: string;
  amount: number;
  method: AccountType;
  note: string;
  created_by: string;
  created_at: string;
}

export interface LedgerEntry {
  id: string;
  account: AccountType;
  entry_type: EntryType;
  amount: number;
  description: string;
  source: EntrySource;
  category?: LedgerCategory;
  invoice_number: number | null;
  customer_id: string | null;
  created_by: string;
  created_at: string;
}

export interface DayClose {
  id: string;
  close_date: string;
  opening_cash?: number;
  opening_momo?: number;
  expected_cash: number;
  expected_momo: number;
  actual_cash: number;
  actual_momo: number;
  difference_cash: number;
  difference_momo: number;
  notes: string;
  created_by: string;
  unlocked_by: string | null;
  unlock_note: string | null;
  created_at: string;
}

export function formatInvoiceNumber(n: number): string {
  return `INV-${String(n).padStart(3, '0')}`;
}

export interface SessionUser extends AppUser {
  session_token: string;
}

export function formatReceiptNumber(n: number): string {
  return `REC-${String(n).padStart(3, '0')}`;
}

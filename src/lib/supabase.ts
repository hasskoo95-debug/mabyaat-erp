import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string;

export const supabase = createClient(supabaseUrl, supabaseAnonKey);

async function hashPassword(username: string, password: string): Promise<string> {
  const data = new TextEncoder().encode(`${username.toLowerCase().trim()}:${password}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function sha256TextInput(username: string, password: string): Promise<string> {
  return hashPassword(username, password);
}

export function rpc<T>(fn: string, args: Record<string, unknown>) {
  return supabase.rpc(fn, args) as unknown as { data: T | null; error: { message: string } | null };
}

export function friendlyError(message: string, lang: 'ar' | 'en'): string {
  if (message.includes('INVALID_CREDENTIALS'))
    return lang === 'ar' ? 'اسم المستخدم أو كلمة المرور غير صحيحة' : 'Incorrect username or password';
  if (message.includes('MISSING_CREDENTIALS') || message.includes('MISSING_FIELDS'))
    return lang === 'ar' ? 'يرجى تعبئة جميع الحقول المطلوبة' : 'Please fill in all required fields';
  if (message.includes('ADMIN_ONLY'))
    return lang === 'ar' ? 'هذه العملية للمدير فقط' : 'Admin only operation';
  if (message.includes('USER_EXISTS'))
    return lang === 'ar' ? 'اسم المستخدم موجود بالفعل' : 'Username already exists';
  if (message.includes('USER_NOT_FOUND'))
    return lang === 'ar' ? 'المستخدم غير موجود' : 'User not found';
  if (message.includes('LAST_ADMIN'))
    return lang === 'ar' ? 'يجب أن يبقى حساب مدير واحد على الأقل' : 'At least one admin must remain';
  if (message.includes('CANNOT_DELETE_SELF'))
    return lang === 'ar' ? 'لا يمكنك حذف حسابك الحالي' : 'You cannot delete your own account';
  if (message.includes('CREDIT_LIMIT:'))
    return lang === 'ar'
      ? `يتجاوز السقف الائتماني للعميل (${message.split(':')[1]} UGX)`
      : `Exceeds the customer credit limit (${message.split(':')[1]} UGX)`;
  if (message.includes('INSUFFICIENT_STOCK:')) {
    const [, name, avail] = message.split(':');
    return lang === 'ar'
      ? `المخزون غير كافٍ: ${name} (المتوفر ${avail})`
      : `Not enough stock: ${name} (available ${avail})`;
  }
  if (message.includes('BAD_PARTIAL_AMOUNT:'))
    return lang === 'ar'
      ? `المبلغ المدفوع غير صالح (يجب أن يكون بين 0 و ${message.split(':')[1]} UGX)`
      : `Invalid paid amount (must be between 0 and ${message.split(':')[1]} UGX)`;
  if (message.includes('BAD_QUANTITY'))
    return lang === 'ar' ? 'الكمية غير صالحة' : 'Invalid quantity';
  if (message.includes('BAD_PRICE'))
    return lang === 'ar' ? 'السعر غير صالح' : 'Invalid price';
  if (message.includes('BAD_AMOUNT'))
    return lang === 'ar' ? 'المبلغ غير صالح' : 'Invalid amount';
  if (message.includes('EMPTY_ITEMS'))
    return lang === 'ar' ? 'أضف منتجات إلى الفاتورة أولاً' : 'Add products to the invoice first';
  if (message.includes('AMOUNT_EXCEEDS_DEBT:'))
    return lang === 'ar' ? 'المبلغ يتجاوز دين العميل' : 'Amount exceeds the customer debt';
  if (message.includes('DAY_LOCKED'))
    return lang === 'ar'
      ? 'هذا اليوم مقفل، يحتاج المدير لفتحه أولاً'
      : 'This day is locked; an admin must unlock it first';
  if (message.includes('INSUFFICIENT_BALANCE:'))
    return lang === 'ar'
      ? `الرصيد غير كافٍ في الحساب (المتاح ${message.split(':')[1]} UGX)`
      : `Insufficient balance in account (available ${message.split(':')[1]} UGX)`;
  if (message.includes('RETURN_EXCEEDS_SOLD:')) {
    const [, name, avail] = message.split(':');
    return lang === 'ar'
      ? `الكمية المرتجعة تتجاوز المتاح للإرجاع للصنف ${name} (${avail})`
      : `Return quantity exceeds returnable amount for ${name} (${avail})`;
  }
  if (message.includes('DAY_NOT_FOUND'))
    return lang === 'ar' ? 'سجل الإقفال غير موجود' : 'Day close record not found';
  if (message.includes('ENTRY_NOT_FOUND'))
    return lang === 'ar' ? 'الحركة غير موجودة' : 'Ledger entry not found';
  if (message.includes('MANUAL_ONLY'))
    return lang === 'ar'
      ? 'يمكن تعديل أو حذف الحركات اليدوية فقط'
      : 'Only manual entries can be edited or deleted';
  if (message.includes('ALREADY_RETURNED'))
    return lang === 'ar' ? 'تم إرجاع هذه الفاتورة بالفعل' : 'This invoice was already returned';
  if (message.includes('INVOICE_NOT_FOUND'))
    return lang === 'ar' ? 'الفاتورة غير موجودة' : 'Invoice not found';
  if (message.includes('CUSTOMER_NOT_FOUND'))
    return lang === 'ar' ? 'العميل غير موجود' : 'Customer not found';
  if (message.includes('PRODUCT_NOT_FOUND'))
    return lang === 'ar' ? 'المنتج غير موجود' : 'Product not found';
  if (message.includes('products_product_code_key'))
    return lang === 'ar' ? 'كود المنتج مستخدم بالفعل لمنتج آخر' : 'Product code is already in use';
  if (message.includes('duplicate key'))
    return lang === 'ar' ? 'هذه القيمة مكررة ومستخدمة بالفعل' : 'This value already exists';
  if (message.includes('Failed to fetch') || message.includes('NetworkError'))
    return lang === 'ar'
      ? 'تعذر الاتصال بالسيرفر، تأكد من الاتصال بالإنترنت'
      : 'Could not reach the server. Check your internet connection.';
  return message;
}

import { supabase, sha256TextInput } from './supabase';
import {
  enqueueOfflineOp,
  generateClientRef,
  getOfflineQueue,
  isNetworkError,
  removeOfflineOp,
  updateOfflineOpError,
} from './offline';
import type {
  AppUser,
  CompanySettings,
  Product,
  Customer,
  Invoice,
  InvoiceItem,
  StockMovement,
  CollectionReceipt,
  LedgerEntry,
  DayClose,
  Role,
  SessionUser,
} from './types';

async function fetchAllPages<T>(
  table: string,
  orderBy?: { column: string; ascending: boolean },
  pageSize = 1000,
): Promise<T[]> {
  const rows: T[] = [];
  let from = 0;
  for (;;) {
    let query = supabase.from(table).select('*').range(from, from + pageSize - 1);
    if (orderBy) {
      query = query.order(orderBy.column, { ascending: orderBy.ascending });
    }
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    const batch = (data ?? []) as T[];
    rows.push(...batch);
    if (batch.length < pageSize) break;
    from += pageSize;
  }
  return rows;
}

export async function fetchAll() {
  const [products, customers, invoices, items, movements, receipts, ledger, dayCloses] =
    await Promise.all([
      fetchAllPages<Product>('products', { column: 'created_at', ascending: false }),
      fetchAllPages<Customer>('customers', { column: 'created_at', ascending: false }),
      fetchAllPages<Invoice>('invoices', { column: 'number', ascending: false }),
      fetchAllPages<InvoiceItem>('invoice_items'),
      fetchAllPages<StockMovement>('stock_movements', { column: 'created_at', ascending: false }),
      fetchAllPages<CollectionReceipt>('collection_receipts', { column: 'number', ascending: false }),
      fetchAllPages<LedgerEntry>('ledger_entries', { column: 'created_at', ascending: false }),
      fetchAllPages<DayClose>('day_closes', { column: 'close_date', ascending: false }),
    ]);

  const itemsByInvoice = new Map<string, InvoiceItem[]>();
  for (const it of items) {
    const list = itemsByInvoice.get(it.invoice_id!) ?? [];
    list.push(it);
    itemsByInvoice.set(it.invoice_id!, list);
  }

  return {
    products,
    customers,
    invoices: invoices.map((inv) => ({
      ...inv,
      items: itemsByInvoice.get(inv.id) ?? [],
    })),
    movements,
    receipts,
    ledger,
    dayCloses,
  };
}

export async function login(username: string, password: string): Promise<SessionUser> {
  const hash = await sha256TextInput(username, password);
  const { data, error } = await supabase.rpc('app_login', {
    p_username: username,
    p_password_hash: hash,
  });
  if (error) throw new Error(error.message);
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) throw new Error('INVALID_CREDENTIALS');
  return {
    id: row.id,
    username: row.username,
    role: row.role as Role,
    session_token: row.session_token ?? '',
  };
}

export async function checkSession(username: string, token: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('app_check_session', {
    p_username: username,
    p_token: token,
  });
  // Keep user signed in during transient network/server hiccups
  if (error) return true;
  return data === true;
}

export async function logoutSession(username: string, token: string): Promise<void> {
  // Optional RPC added in hardening migration; ignore errors if not yet applied.
  await supabase.rpc('app_logout', {
    p_username: username,
    p_token: token,
  }).then(() => undefined, () => undefined);
}

export async function fetchCompanySettings(): Promise<CompanySettings> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('*')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (
    data ?? {
      id: 1,
      name_ar: '',
      name_en: '',
      address: '',
      phone1: '',
      phone2: '',
      footer_note: '',
    }
  );
}

export async function updateCompanySettings(
  caller: string,
  values: Omit<CompanySettings, 'id'>,
) {
  const { error } = await supabase.rpc('update_company_settings', {
    p_caller: caller,
    p_name_ar: values.name_ar,
    p_name_en: values.name_en,
    p_address: values.address,
    p_phone1: values.phone1,
    p_phone2: values.phone2,
    p_footer_note: values.footer_note,
  });
  if (error) throw new Error(error.message);
}

export async function listUsers(caller: string) {
  const { data, error } = await supabase.rpc('app_list_users', { p_caller: caller });
  if (error) throw new Error(error.message);
  return (data ?? []) as (AppUser & { created_at: string })[];
}

export async function createUser(
  caller: string,
  username: string,
  password: string,
  role: Role,
) {
  const hash = await sha256TextInput(username, password);
  const { error } = await supabase.rpc('app_create_user', {
    p_caller: caller,
    p_username: username,
    p_password_hash: hash,
    p_role: role,
  });
  if (error) throw new Error(error.message);
}

export async function updateUser(
  caller: string,
  userId: string,
  username: string,
  password: string | null,
  role: Role,
) {
  const hash = password ? await sha256TextInput(username, password) : null;
  const { error } = await supabase.rpc('app_update_user', {
    p_caller: caller,
    p_user_id: userId,
    p_username: username,
    p_password_hash: hash,
    p_role: role,
  });
  if (error) throw new Error(error.message);
}

export async function deleteUser(caller: string, userId: string) {
  const { error } = await supabase.rpc('app_delete_user', {
    p_caller: caller,
    p_user_id: userId,
  });
  if (error) throw new Error(error.message);
}

export async function nextProductCode(): Promise<number> {
  const { data, error } = await supabase.rpc('next_product_code');
  if (error) throw new Error(error.message);
  const row = Array.isArray(data) ? data[0] : data;
  return Number(row) || 1001;
}

export async function insertProduct(values: {
  product_code?: number | null;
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
}) {
  const { error } = await supabase.from('products').insert({
    ...values,
    product_code: values.product_code ?? null,
  });
  if (error) throw new Error(error.message);
}

export async function updateProduct(id: string, values: Partial<Product>) {
  const { error } = await supabase.from('products').update(values).eq('id', id);
  if (error) throw new Error(error.message);
}

export async function deleteProduct(id: string) {
  const { error } = await supabase.from('products').delete().eq('id', id);
  if (error) throw new Error(error.message);
}

export async function restock(
  productId: string,
  packs: number,
  units: number,
  note: string,
  createdBy: string,
) {
  const { error } = await supabase.rpc('restock_product', {
    p_product_id: productId,
    p_packs: packs,
    p_units: units,
    p_note: note,
    p_created_by: createdBy,
  });
  if (error) throw new Error(error.message);
}

export async function adjustStock(args: {
  caller: string;
  product_id: string;
  type: 'adjustment_loss' | 'adjustment_surplus';
  packs: number;
  units: number;
  note: string;
}): Promise<number> {
  const { data, error } = await supabase.rpc('adjust_stock', {
    p_caller: args.caller,
    p_product_id: args.product_id,
    p_type: args.type,
    p_packs: args.packs,
    p_units: args.units,
    p_note: args.note,
  });
  if (error) throw new Error(error.message);
  return Number(data) || 0;
}

export async function insertCustomer(values: {
  shop_name: string;
  name: string;
  phone: string;
  credit_limit: number;
}) {
  const { error } = await supabase.from('customers').insert(values);
  if (error) throw new Error(error.message);
}

export async function updateCustomer(id: string, values: Partial<Customer>) {
  const { error } = await supabase.from('customers').update(values).eq('id', id);
  if (error) throw new Error(error.message);
}

export async function deleteCustomer(id: string) {
  const { error } = await supabase.from('customers').delete().eq('id', id);
  if (error) throw new Error(error.message);
}

export async function createInvoice(args: {
  customer_id: string;
  payment_method: string;
  discount_percent: number;
  payment_reference: string;
  items: { product_id: string; packs: number; units: number; unit_price: number; tier: string }[];
  paid_amount?: number;
  paid_cash?: number;
  paid_momo?: number;
  created_by: string;
}): Promise<{ id: string; offline: boolean; client_ref: string }> {
  const clientRef = generateClientRef();
  if (!navigator.onLine) {
    await enqueueOfflineOp({
      id: clientRef,
      client_ref: clientRef,
      kind: 'create_invoice',
      payload: args,
      created_at: new Date().toISOString(),
    });
    return { id: `offline-${clientRef}`, offline: true, client_ref: clientRef };
  }
  try {
    const { data, error } = await supabase.rpc('create_invoice', {
      p_customer_id: args.customer_id,
      p_payment_method: args.payment_method,
      p_discount_percent: args.discount_percent,
      p_payment_reference: args.payment_reference,
      p_items: args.items,
      p_created_by: args.created_by,
      p_paid_amount: args.paid_amount ?? null,
      p_client_ref: clientRef,
      p_paid_cash: args.paid_cash ?? null,
      p_paid_momo: args.paid_momo ?? null,
    });
    if (error) throw new Error(error.message);
    return { id: data as string, offline: false, client_ref: clientRef };
  } catch (err) {
    if (isNetworkError(err)) {
      await enqueueOfflineOp({
        id: clientRef,
        client_ref: clientRef,
        kind: 'create_invoice',
        payload: args,
        created_at: new Date().toISOString(),
      });
      return { id: `offline-${clientRef}`, offline: true, client_ref: clientRef };
    }
    throw err;
  }
}

export async function fetchInvoiceById(invoiceId: string): Promise<Invoice | null> {
  const [invRes, itemsRes] = await Promise.all([
    supabase.from('invoices').select('*').eq('id', invoiceId).maybeSingle(),
    supabase.from('invoice_items').select('*').eq('invoice_id', invoiceId),
  ]);
  if (invRes.error) throw new Error(invRes.error.message);
  if (itemsRes.error) throw new Error(itemsRes.error.message);
  if (!invRes.data) return null;
  return {
    ...(invRes.data as Invoice),
    items: (itemsRes.data ?? []) as InvoiceItem[],
  };
}

export async function returnInvoice(invoiceId: string, createdBy: string) {
  const { error } = await supabase.rpc('return_invoice', {
    p_invoice_id: invoiceId,
    p_created_by: createdBy,
  });
  if (error) throw new Error(error.message);
}

export async function returnInvoiceItems(args: {
  caller: string;
  invoice_id: string;
  items: { invoice_item_id: string; return_units: number }[];
  refund_method: 'cash' | 'mobile_money';
  note: string;
}) {
  const { data, error } = await supabase.rpc('return_invoice_items', {
    p_caller: args.caller,
    p_invoice_id: args.invoice_id,
    p_items: args.items,
    p_refund_method: args.refund_method,
    p_note: args.note,
  });
  if (error) throw new Error(error.message);
  return Number(data) || 0;
}

export async function deleteInvoice(invoiceId: string, createdBy: string) {
  const { error } = await supabase.rpc('delete_invoice', {
    p_invoice_id: invoiceId,
    p_created_by: createdBy,
  });
  if (error) throw new Error(error.message);
}

export async function settleDebt(args: {
  customer_id: string;
  amount: number;
  method: string;
  note: string;
  created_by: string;
}): Promise<{ receiptNo: number; offline: boolean; client_ref: string }> {
  const clientRef = generateClientRef();
  if (!navigator.onLine) {
    await enqueueOfflineOp({
      id: clientRef,
      client_ref: clientRef,
      kind: 'settle_debt',
      payload: args,
      created_at: new Date().toISOString(),
    });
    return { receiptNo: 0, offline: true, client_ref: clientRef };
  }
  try {
    const { data, error } = await supabase.rpc('settle_customer_debt', {
      p_customer_id: args.customer_id,
      p_amount: args.amount,
      p_method: args.method,
      p_note: args.note,
      p_created_by: args.created_by,
      p_client_ref: clientRef,
    });
    if (error) throw new Error(error.message);
    return { receiptNo: data as number, offline: false, client_ref: clientRef };
  } catch (err) {
    if (isNetworkError(err)) {
      await enqueueOfflineOp({
        id: clientRef,
        client_ref: clientRef,
        kind: 'settle_debt',
        payload: args,
        created_at: new Date().toISOString(),
      });
      return { receiptNo: 0, offline: true, client_ref: clientRef };
    }
    throw err;
  }
}

export async function syncOfflineQueue(): Promise<{ synced: number; failed: number }> {
  if (!navigator.onLine) return { synced: 0, failed: 0 };
  const queue = await getOfflineQueue();
  let synced = 0;
  let failed = 0;

  for (const op of queue) {
    try {
      if (op.kind === 'create_invoice') {
        const { error } = await supabase.rpc('create_invoice', {
          p_customer_id: op.payload.customer_id,
          p_payment_method: op.payload.payment_method,
          p_discount_percent: op.payload.discount_percent,
          p_payment_reference: op.payload.payment_reference,
          p_items: op.payload.items,
          p_created_by: op.payload.created_by,
          p_paid_amount: op.payload.paid_amount ?? null,
          p_client_ref: op.client_ref,
          p_paid_cash: op.payload.paid_cash ?? null,
          p_paid_momo: op.payload.paid_momo ?? null,
        });
        if (error) throw new Error(error.message);
      } else if (op.kind === 'settle_debt') {
        const { error } = await supabase.rpc('settle_customer_debt', {
          p_customer_id: op.payload.customer_id,
          p_amount: op.payload.amount,
          p_method: op.payload.method,
          p_note: op.payload.note,
          p_created_by: op.payload.created_by,
          p_client_ref: op.client_ref,
        });
        if (error) throw new Error(error.message);
      }
      await removeOfflineOp(op.id);
      synced += 1;
    } catch (err) {
      if (isNetworkError(err)) {
        break;
      }
      failed += 1;
      await updateOfflineOpError(op.id, (err as Error).message);
    }
  }
  return { synced, failed };
}

export async function ledgerManual(args: {
  caller: string;
  account: string;
  entry_type: string;
  amount: number;
  description: string;
  created_by: string;
  category?: string;
}) {
  const { error } = await supabase.rpc('ledger_manual', {
    p_caller: args.caller,
    p_account: args.account,
    p_entry_type: args.entry_type,
    p_amount: args.amount,
    p_description: args.description,
    p_created_by: args.created_by,
    p_category: args.category ?? 'other',
  });
  if (error) throw new Error(error.message);
}

export async function ledgerUpdateManual(args: {
  caller: string;
  id: string;
  account: string;
  entry_type: string;
  amount: number;
  description: string;
  category?: string;
}) {
  const { error } = await supabase.rpc('ledger_update_manual', {
    p_caller: args.caller,
    p_id: args.id,
    p_account: args.account,
    p_entry_type: args.entry_type,
    p_amount: args.amount,
    p_description: args.description,
    p_category: args.category ?? 'other',
  });
  if (error) throw new Error(error.message);
}

export async function ledgerDeleteManual(caller: string, id: string) {
  const { error } = await supabase.rpc('ledger_delete_manual', {
    p_caller: caller,
    p_id: id,
  });
  if (error) throw new Error(error.message);
}

export async function resetBusinessData(caller: string, includeCatalog: boolean) {
  const { error } = await supabase.rpc('reset_business_data', {
    p_caller: caller,
    p_include_catalog: includeCatalog,
  });
  if (error) throw new Error(error.message);
}

export async function closeDay(args: {
  caller: string;
  close_date: string;
  expected_cash: number;
  expected_momo: number;
  actual_cash: number;
  actual_momo: number;
  notes: string;
  created_by: string;
  opening_cash?: number;
  opening_momo?: number;
}) {
  const { error } = await supabase.rpc('close_day', {
    p_caller: args.caller,
    p_close_date: args.close_date,
    p_expected_cash: args.expected_cash,
    p_expected_momo: args.expected_momo,
    p_actual_cash: args.actual_cash,
    p_actual_momo: args.actual_momo,
    p_notes: args.notes,
    p_created_by: args.created_by,
    p_opening_cash: args.opening_cash ?? 0,
    p_opening_momo: args.opening_momo ?? 0,
  });
  if (error) throw new Error(error.message);
}

export async function unlockDay(args: { caller: string; close_date: string; note: string }) {
  const { error } = await supabase.rpc('unlock_day', {
    p_caller: args.caller,
    p_close_date: args.close_date,
    p_note: args.note,
  });
  if (error) throw new Error(error.message);
}

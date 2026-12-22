/*
# Mabyaat ERP cloud schema: users, packaging inventory, receipts, day close

1. Plain-English explanation
   Moves the whole ERP to the cloud so data syncs across all devices/browsers.
   Extends the existing tables and creates new ones for: custom user accounts
   (app_users) with hashed passwords and roles; packaging-aware products
   (pack type, units per pack, size, cost price, two selling prices per single
   unit, minimum stock threshold); a stock movement log; customers with shop
   name and credit limit; numbered debt collection receipts; invoice discounts;
   invoice returns; and end-of-day cash reconciliation records with an
   admin-only lock.

2. New Tables
   - `app_users`: id, username (unique), password_hash (sha256 hex of
     "username:password"), role ('admin'|'cashier'), created_at.
     Seeded with admin / 1234.
   - `stock_movements`: product_id, movement_type ('stock_in'|'sale'|'sale_return'),
     packs, units, quantity_units (total single units), note, customer_id,
     invoice_id, invoice_number, created_by, created_at.
   - `collection_receipts`: number, customer_id, amount, method, note,
     created_by, created_at.
   - `day_closes`: close_date (unique), expected_cash, expected_momo,
     actual_cash, actual_momo, difference_cash, difference_momo, notes,
     created_by, unlocked_by, unlock_note, created_at.

3. Modified Tables (all changes additive and idempotent — no data lost)
   - `products`: add pack_type, units_per_pack, size_value, size_unit,
     cost_price, regular_price (backfilled from selling_price),
     warehouse_price, stock_units (backfilled from stock_quantity),
     min_stock_units.
   - `customers`: add shop_name, credit_limit, total_purchases.
   - `invoices`: add number (unique, backfilled sequentially by date),
     customer_name, shop_name, payment_method (backfilled from payment_type),
     payment_reference, subtotal, discount_percent, discount_amount,
     created_by, returned_at.
   - `invoice_items`: add packs, units, total_units (backfilled from quantity),
     tier (backfilled 'regular'), cost_price.
   - `ledger_entries`: add account (backfilled 'cash'), created_by,
     invoice_number; widen the source check to allow 'invoice' and 'refund'.

4. Functions (SECURITY DEFINER, validated server-side)
   - `app_login(p_username, p_password_hash)`: returns the user row on match.
   - `app_is_admin(p_caller)` helper.
   - `app_list_users / app_create_user / app_update_user / app_delete_user`:
     admin-only account management (cannot delete/demote the last admin,
     cannot delete self).
   - `create_invoice(...)`: atomic invoice creation with stock validation and
     deduction, stock movement rows, ledger deposit (cash/mobile money) or
     credit-limit-checked debt increase.
   - `return_invoice(p_invoice_id, p_created_by)`: full-invoice return; restores
     stock, logs movements, refunds via ledger withdrawal (cash/mobile money)
     or reduces customer debt (credit).
   - `restock_product(...)`: stock-in with movement log.
   - `settle_customer_debt(...)`: numbered collection receipt + debt reduction +
     ledger deposit.
   - `ledger_manual(...)`: admin-only manual deposit/withdrawal.
   - `close_day(...)`: saves/updates the day reconciliation (re-closing a saved
     day requires admin unlock first; unlock clears after re-close and notes
     are preserved).
   - `unlock_day(...)`: admin-only unlock with audit note.

5. Security
   - RLS enabled on every table. The app authenticates through the RPCs
     (there is no Supabase-auth session), so product/customer/invoice/ledger
     data is intentionally shared to anon+authenticated (documented internal
     tool). app_users itself is NOT readable or writable through the Data API —
     accounts are managed only via the admin-checked RPCs above.
   - Explicit grants for anon + authenticated on the business tables, and
     EXECUTE on the functions; revoked from PUBLIC.
   - Passwords are never stored in plaintext: the client hashes
     "username:password" with SHA-256 before calling app_login.

6. Important notes
   - Credit limit 0 means "no limit".
   - Old LocalStorage-era tables that already existed in this database are
     extended in place; nothing is dropped or overwritten.
*/

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS app_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'cashier' CHECK (role IN ('admin','cashier')),
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO app_users (username, password_hash, role)
VALUES ('admin', encode(digest('admin:1234', 'sha256'), 'hex'), 'admin')
ON CONFLICT (username) DO NOTHING;

-- ===== Extend existing tables (idempotent) =====

ALTER TABLE products ADD COLUMN IF NOT EXISTS pack_type text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS units_per_pack integer NOT NULL DEFAULT 1 CHECK (units_per_pack > 0);
ALTER TABLE products ADD COLUMN IF NOT EXISTS size_value numeric(12,3) NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN IF NOT EXISTS size_unit text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS cost_price numeric(14,2) NOT NULL DEFAULT 0 CHECK (cost_price >= 0);
ALTER TABLE products ADD COLUMN IF NOT EXISTS regular_price numeric(14,2) NOT NULL DEFAULT 0 CHECK (regular_price >= 0);
ALTER TABLE products ADD COLUMN IF NOT EXISTS warehouse_price numeric(14,2) NOT NULL DEFAULT 0 CHECK (warehouse_price >= 0);
ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_units integer NOT NULL DEFAULT 0 CHECK (stock_units >= 0);
ALTER TABLE products ADD COLUMN IF NOT EXISTS min_stock_units integer NOT NULL DEFAULT 0 CHECK (min_stock_units >= 0);
UPDATE products SET regular_price = selling_price WHERE regular_price = 0 AND selling_price IS NOT NULL AND selling_price > 0;
UPDATE products SET stock_units = stock_quantity WHERE stock_units = 0 AND stock_quantity IS NOT NULL AND stock_quantity > 0;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS shop_name text NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS credit_limit numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS total_purchases numeric(14,2) NOT NULL DEFAULT 0 CHECK (total_purchases >= 0);

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS number integer;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS customer_name text NOT NULL DEFAULT '';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS shop_name text NOT NULL DEFAULT '';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'cash';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_reference text NOT NULL DEFAULT '';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS subtotal numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS discount_percent numeric(5,2) NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS discount_amount numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS created_by text NOT NULL DEFAULT '';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS returned_at timestamptz;
UPDATE invoices SET payment_method = payment_type::text WHERE payment_method = 'cash' AND payment_type IS NOT NULL;
UPDATE invoices SET subtotal = total WHERE subtotal = 0 AND total > 0;
UPDATE invoices SET customer_name = COALESCE((SELECT c.name FROM customers c WHERE c.id = invoices.customer_id), customer_name);
DO $$
DECLARE
  r record;
  i integer := 0;
BEGIN
  FOR r IN SELECT id FROM invoices WHERE number IS NULL ORDER BY created_at
  LOOP
    i := i + 1;
    UPDATE invoices SET number = i WHERE id = r.id;
  END LOOP;
END $$;
UPDATE invoices SET number = 0 WHERE number IS NULL;
ALTER TABLE invoices ALTER COLUMN number SET NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoices_number_key') THEN
    ALTER TABLE invoices ADD CONSTRAINT invoices_number_key UNIQUE (number);
  END IF;
END $$;

ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS packs integer NOT NULL DEFAULT 0;
ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS units integer NOT NULL DEFAULT 0;
ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS total_units integer NOT NULL DEFAULT 0;
ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS tier text NOT NULL DEFAULT 'regular';
ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS cost_price numeric(14,2) NOT NULL DEFAULT 0;
UPDATE invoice_items SET total_units = quantity WHERE total_units = 0 AND quantity IS NOT NULL;

ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS account text NOT NULL DEFAULT 'cash';
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS created_by text NOT NULL DEFAULT '';
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS invoice_number integer;
ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_source_check;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_source_check
  CHECK (source IN ('manual','cash_invoice','debt_settlement','invoice','refund'));
UPDATE ledger_entries SET account = 'cash'
  WHERE account = 'cash' AND source = 'cash_invoice'
  AND invoice_number IS NULL
  AND description LIKE '%mobile%';

-- ===== New tables =====

CREATE TABLE IF NOT EXISTS stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  movement_type text NOT NULL CHECK (movement_type IN ('stock_in','sale','sale_return')),
  packs integer NOT NULL DEFAULT 0 CHECK (packs >= 0),
  units integer NOT NULL DEFAULT 0 CHECK (units >= 0),
  quantity_units integer NOT NULL CHECK (quantity_units > 0),
  note text NOT NULL DEFAULT '',
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  invoice_id uuid REFERENCES invoices(id) ON DELETE SET NULL,
  invoice_number integer,
  created_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS collection_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number integer NOT NULL UNIQUE,
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  method text NOT NULL CHECK (method IN ('cash','mobile_money')),
  note text NOT NULL DEFAULT '',
  created_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS day_closes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  close_date date NOT NULL UNIQUE,
  expected_cash numeric(14,2) NOT NULL DEFAULT 0,
  expected_momo numeric(14,2) NOT NULL DEFAULT 0,
  actual_cash numeric(14,2) NOT NULL DEFAULT 0,
  actual_momo numeric(14,2) NOT NULL DEFAULT 0,
  difference_cash numeric(14,2) NOT NULL DEFAULT 0,
  difference_momo numeric(14,2) NOT NULL DEFAULT 0,
  notes text NOT NULL DEFAULT '',
  created_by text NOT NULL DEFAULT '',
  unlocked_by text,
  unlock_note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id);
CREATE INDEX IF NOT EXISTS idx_invoices_created ON invoices(created_at);
CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items(invoice_id);
CREATE INDEX IF NOT EXISTS idx_movements_product ON stock_movements(product_id);
CREATE INDEX IF NOT EXISTS idx_ledger_created ON ledger_entries(created_at);

-- ===== RLS =====

ALTER TABLE app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE collection_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE day_closes ENABLE ROW LEVEL SECURITY;

-- Internal shared business data (single shop, custom app-level login):
-- intentionally readable/writable by the app's anon-key client.
DROP POLICY IF EXISTS "products_select" ON products;
CREATE POLICY "products_select" ON products FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "products_insert" ON products;
CREATE POLICY "products_insert" ON products FOR INSERT TO anon, authenticated WITH CHECK (true);
DROP POLICY IF EXISTS "products_update" ON products;
CREATE POLICY "products_update" ON products FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "products_delete" ON products;
CREATE POLICY "products_delete" ON products FOR DELETE TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "customers_select" ON customers;
CREATE POLICY "customers_select" ON customers FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "customers_insert" ON customers;
CREATE POLICY "customers_insert" ON customers FOR INSERT TO anon, authenticated WITH CHECK (true);
DROP POLICY IF EXISTS "customers_update" ON customers;
CREATE POLICY "customers_update" ON customers FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS "customers_delete" ON customers;
CREATE POLICY "customers_delete" ON customers FOR DELETE TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "invoices_select" ON invoices;
CREATE POLICY "invoices_select" ON invoices FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "invoices_insert" ON invoices;
CREATE POLICY "invoices_insert" ON invoices FOR INSERT TO anon, authenticated WITH CHECK (true);
DROP POLICY IF EXISTS "invoices_update" ON invoices;
CREATE POLICY "invoices_update" ON invoices FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "invoice_items_select" ON invoice_items;
CREATE POLICY "invoice_items_select" ON invoice_items FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "movements_select" ON stock_movements;
CREATE POLICY "movements_select" ON stock_movements FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "receipts_select" ON collection_receipts;
CREATE POLICY "receipts_select" ON collection_receipts FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "ledger_select" ON ledger_entries;
CREATE POLICY "ledger_select" ON ledger_entries FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "day_closes_select" ON day_closes;
CREATE POLICY "day_closes_select" ON day_closes FOR SELECT TO anon, authenticated USING (true);

-- app_users: no direct Data API access; only the RPCs below (login + admin
-- management) touch it. This keeps password hashes out of client queries.
REVOKE ALL ON app_users FROM anon, authenticated;

-- ===== Functions =====

CREATE OR REPLACE FUNCTION app_login(p_username text, p_password_hash text)
RETURNS app_users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user app_users%ROWTYPE;
BEGIN
  IF p_username IS NULL OR p_password_hash IS NULL THEN
    RAISE EXCEPTION 'MISSING_CREDENTIALS';
  END IF;
  SELECT * INTO v_user FROM app_users
    WHERE username = lower(trim(p_username))
      AND password_hash = p_password_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_CREDENTIALS';
  END IF;
  RETURN v_user;
END;
$$;

CREATE OR REPLACE FUNCTION app_is_admin(p_caller text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role text;
BEGIN
  SELECT role INTO v_role FROM app_users WHERE username = lower(trim(p_caller));
  RETURN v_role = 'admin';
END;
$$;

CREATE OR REPLACE FUNCTION app_list_users(p_caller text)
RETURNS TABLE (id uuid, username text, role text, created_at timestamptz)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT u.id, u.username, u.role, u.created_at
  FROM app_users u
  WHERE app_is_admin(p_caller)
  ORDER BY u.created_at;
$$;

CREATE OR REPLACE FUNCTION app_create_user(p_caller text, p_username text, p_password_hash text, p_role text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT app_is_admin(p_caller) THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;
  IF p_username IS NULL OR length(trim(p_username)) = 0 OR p_password_hash IS NULL THEN
    RAISE EXCEPTION 'MISSING_FIELDS';
  END IF;
  IF p_role NOT IN ('admin','cashier') THEN
    RAISE EXCEPTION 'BAD_ROLE';
  END IF;
  IF EXISTS (SELECT 1 FROM app_users WHERE username = lower(trim(p_username))) THEN
    RAISE EXCEPTION 'USER_EXISTS';
  END IF;
  INSERT INTO app_users (username, password_hash, role)
  VALUES (lower(trim(p_username)), p_password_hash, p_role)
  RETURNING id INTO p_username;
  RETURN p_username::uuid;
END;
$$;

CREATE OR REPLACE FUNCTION app_update_user(p_caller text, p_user_id uuid, p_username text, p_password_hash text, p_role text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_current_role text;
  v_new_role text := p_role;
BEGIN
  IF NOT app_is_admin(p_caller) THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;
  SELECT role INTO v_current_role FROM app_users WHERE id = p_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;
  IF v_new_role IS NULL OR v_new_role NOT IN ('admin','cashier') THEN
    v_new_role := v_current_role;
  END IF;
  IF v_current_role = 'admin' AND v_new_role <> 'admin'
     AND (SELECT count(*) FROM app_users WHERE role = 'admin') = 1 THEN
    RAISE EXCEPTION 'LAST_ADMIN';
  END IF;
  IF p_username IS NULL OR length(trim(p_username)) = 0 THEN
    RAISE EXCEPTION 'MISSING_FIELDS';
  END IF;
  IF EXISTS (SELECT 1 FROM app_users WHERE username = lower(trim(p_username)) AND id <> p_user_id) THEN
    RAISE EXCEPTION 'USER_EXISTS';
  END IF;
  UPDATE app_users
  SET username = lower(trim(p_username)),
      password_hash = COALESCE(p_password_hash, password_hash),
      role = v_new_role
  WHERE id = p_user_id;
END;
$$;

CREATE OR REPLACE FUNCTION app_delete_user(p_caller text, p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role text;
  v_username text;
BEGIN
  IF NOT app_is_admin(p_caller) THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;
  SELECT role, username INTO v_role, v_username FROM app_users WHERE id = p_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;
  IF v_username = lower(trim(p_caller)) THEN
    RAISE EXCEPTION 'CANNOT_DELETE_SELF';
  END IF;
  IF v_role = 'admin' AND (SELECT count(*) FROM app_users WHERE role = 'admin') = 1 THEN
    RAISE EXCEPTION 'LAST_ADMIN';
  END IF;
  DELETE FROM app_users WHERE id = p_user_id;
END;
$$;

CREATE OR REPLACE FUNCTION create_invoice(
  p_customer_id uuid,
  p_payment_method text,
  p_discount_percent numeric,
  p_payment_reference text,
  p_items jsonb,
  p_created_by text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice_id uuid;
  v_number integer;
  v_customer customers%ROWTYPE;
  v_item jsonb;
  v_product products%ROWTYPE;
  v_packs integer;
  v_units integer;
  v_total_units integer;
  v_unit_price numeric;
  v_tier text;
  v_line_subtotal numeric;
  v_subtotal numeric := 0;
  v_discount_percent numeric;
  v_discount_amount numeric;
  v_total numeric;
  v_cost numeric := 0;
BEGIN
  IF p_payment_method NOT IN ('cash','mobile_money','credit') THEN
    RAISE EXCEPTION 'BAD_PAYMENT_METHOD';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ITEMS';
  END IF;
  SELECT * INTO v_customer FROM customers WHERE id = p_customer_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_FOUND';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_packs := COALESCE((v_item->>'packs')::integer, 0);
    v_units := COALESCE((v_item->>'units')::integer, 0);
    v_unit_price := (v_item->>'unit_price')::numeric;
    v_tier := v_item->>'tier';
    IF v_packs < 0 OR v_units < 0 OR (v_packs + v_units) = 0 THEN
      RAISE EXCEPTION 'BAD_QUANTITY';
    END IF;
    IF v_unit_price IS NULL OR v_unit_price < 0 THEN
      RAISE EXCEPTION 'BAD_PRICE';
    END IF;
    IF v_tier NOT IN ('regular','warehouse') THEN
      RAISE EXCEPTION 'BAD_TIER';
    END IF;
    SELECT * INTO v_product FROM products WHERE id = (v_item->>'product_id')::uuid;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND';
    END IF;
    v_total_units := v_packs * v_product.units_per_pack + v_units;
    IF v_product.stock_units < v_total_units THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK:%:%', v_product.name, v_product.stock_units;
    END IF;
    v_subtotal := v_subtotal + round(v_total_units * v_unit_price, 2);
    v_cost := v_cost + v_total_units * v_product.cost_price;
  END LOOP;

  v_discount_percent := LEAST(GREATEST(COALESCE(p_discount_percent, 0), 0), 100);
  v_discount_amount := round(v_subtotal * v_discount_percent / 100.0, 2);
  v_total := v_subtotal - v_discount_amount;

  IF p_payment_method = 'credit'
     AND v_customer.credit_limit > 0
     AND v_customer.unpaid_debt + v_total > v_customer.credit_limit THEN
    RAISE EXCEPTION 'CREDIT_LIMIT:%', v_customer.credit_limit;
  END IF;

  SELECT COALESCE(MAX(number), 0) + 1 INTO v_number FROM invoices;

  INSERT INTO invoices (number, customer_id, customer_name, shop_name, payment_method,
                        payment_reference, subtotal, discount_percent, discount_amount,
                        total, created_by)
  VALUES (v_number, p_customer_id, v_customer.name, v_customer.shop_name, p_payment_method,
          COALESCE(p_payment_reference, ''), v_subtotal, v_discount_percent,
          v_discount_amount, v_total, COALESCE(p_created_by, ''))
  RETURNING id INTO v_invoice_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    SELECT * INTO v_product FROM products WHERE id = (v_item->>'product_id')::uuid;
    v_packs := COALESCE((v_item->>'packs')::integer, 0);
    v_units := COALESCE((v_item->>'units')::integer, 0);
    v_unit_price := (v_item->>'unit_price')::numeric;
    v_tier := v_item->>'tier';
    v_total_units := v_packs * v_product.units_per_pack + v_units;
    v_line_subtotal := round(v_total_units * v_unit_price, 2);

    INSERT INTO invoice_items (invoice_id, product_id, product_name, packs, units,
                               total_units, tier, unit_price, cost_price, line_subtotal)
    VALUES (v_invoice_id, v_product.id, v_product.name, v_packs, v_units,
            v_total_units, v_tier, v_unit_price, v_product.cost_price, v_line_subtotal);

    UPDATE products SET stock_units = stock_units - v_total_units WHERE id = v_product.id;

    INSERT INTO stock_movements (product_id, movement_type, packs, units, quantity_units,
                                 note, customer_id, invoice_id, invoice_number, created_by)
    VALUES (v_product.id, 'sale', v_packs, v_units, v_total_units,
            'INV-' || lpad(v_number::text, 3, '0'), p_customer_id, v_invoice_id, v_number,
            COALESCE(p_created_by, ''));
  END LOOP;

  UPDATE customers
  SET total_purchases = total_purchases + v_total,
      unpaid_debt = CASE WHEN p_payment_method = 'credit' THEN unpaid_debt + v_total ELSE unpaid_debt END
  WHERE id = p_customer_id;

  IF p_payment_method <> 'credit' THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source,
                                invoice_number, customer_id, created_by)
    VALUES (
      CASE WHEN p_payment_method = 'cash' THEN 'cash' ELSE 'mobile_money' END,
      'deposit', v_total,
      'INV-' || lpad(v_number::text, 3, '0') || ' — ' || v_customer.name,
      'invoice', v_number, p_customer_id, COALESCE(p_created_by, ''));
  END IF;

  RETURN v_invoice_id;
END;
$$;

CREATE OR REPLACE FUNCTION return_invoice(p_invoice_id uuid, p_created_by text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice invoices%ROWTYPE;
  v_item invoice_items%ROWTYPE;
BEGIN
  SELECT * INTO v_invoice FROM invoices WHERE id = p_invoice_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND';
  END IF;
  IF v_invoice.returned_at IS NOT NULL THEN
    RAISE EXCEPTION 'ALREADY_RETURNED';
  END IF;

  FOR v_item IN SELECT * FROM invoice_items WHERE invoice_id = p_invoice_id
  LOOP
    UPDATE products SET stock_units = stock_units + v_item.total_units WHERE id = v_item.product_id;

    INSERT INTO stock_movements (product_id, movement_type, packs, units, quantity_units,
                                 note, customer_id, invoice_id, invoice_number, created_by)
    VALUES (v_item.product_id, 'sale_return', v_item.packs, v_item.units, v_item.total_units,
            'INV-' || lpad(v_invoice.number::text, 3, '0'), v_invoice.customer_id,
            v_invoice.id, v_invoice.number, COALESCE(p_created_by, ''));
  END LOOP;

  UPDATE customers
  SET total_purchases = GREATEST(total_purchases - v_invoice.total, 0),
      unpaid_debt = CASE WHEN v_invoice.payment_method = 'credit'
                         THEN GREATEST(unpaid_debt - v_invoice.total, 0)
                         ELSE unpaid_debt END
  WHERE id = v_invoice.customer_id;

  IF v_invoice.payment_method <> 'credit' THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source,
                                invoice_number, customer_id, created_by)
    VALUES (CASE WHEN v_invoice.payment_method = 'cash' THEN 'cash' ELSE 'mobile_money' END,
            'withdrawal', v_invoice.total,
            'RETURN INV-' || lpad(v_invoice.number::text, 3, '0') || ' — ' || v_invoice.customer_name,
            'refund', v_invoice.number, v_invoice.customer_id, COALESCE(p_created_by, ''));
  END IF;

  UPDATE invoices SET returned_at = now() WHERE id = p_invoice_id;
END;
$$;

CREATE OR REPLACE FUNCTION restock_product(
  p_product_id uuid,
  p_packs integer,
  p_units integer,
  p_note text,
  p_created_by text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_product products%ROWTYPE;
  v_total_units integer;
BEGIN
  IF p_packs IS NULL OR p_units IS NULL OR (p_packs + p_units) <= 0 THEN
    RAISE EXCEPTION 'BAD_QUANTITY';
  END IF;
  SELECT * INTO v_product FROM products WHERE id = p_product_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRODUCT_NOT_FOUND';
  END IF;
  v_total_units := p_packs * v_product.units_per_pack + p_units;

  UPDATE products SET stock_units = stock_units + v_total_units WHERE id = p_product_id;

  INSERT INTO stock_movements (product_id, movement_type, packs, units, quantity_units,
                               note, created_by)
  VALUES (p_product_id, 'stock_in', p_packs, p_units, v_total_units,
          COALESCE(p_note, ''), COALESCE(p_created_by, ''));
END;
$$;

CREATE OR REPLACE FUNCTION settle_customer_debt(
  p_customer_id uuid,
  p_amount numeric,
  p_method text,
  p_note text,
  p_created_by text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_customer customers%ROWTYPE;
  v_number integer;
BEGIN
  IF p_method NOT IN ('cash','mobile_money') THEN
    RAISE EXCEPTION 'BAD_METHOD';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'BAD_AMOUNT';
  END IF;
  SELECT * INTO v_customer FROM customers WHERE id = p_customer_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_FOUND';
  END IF;
  IF v_customer.unpaid_debt < p_amount THEN
    RAISE EXCEPTION 'AMOUNT_EXCEEDS_DEBT:%', v_customer.unpaid_debt;
  END IF;

  SELECT COALESCE(MAX(number), 0) + 1 INTO v_number FROM collection_receipts;

  UPDATE customers SET unpaid_debt = unpaid_debt - p_amount WHERE id = p_customer_id;

  INSERT INTO collection_receipts (number, customer_id, amount, method, note, created_by)
  VALUES (v_number, p_customer_id, p_amount, p_method, COALESCE(p_note, ''), COALESCE(p_created_by, ''));

  INSERT INTO ledger_entries (account, entry_type, amount, description, source,
                              customer_id, created_by)
  VALUES (CASE WHEN p_method = 'cash' THEN 'cash' ELSE 'mobile_money' END,
          'deposit', p_amount,
          'Collection #' || lpad(v_number::text, 3, '0') || ' — ' || v_customer.name,
          'debt_settlement', p_customer_id, COALESCE(p_created_by, ''));

  RETURN v_number;
END;
$$;

CREATE OR REPLACE FUNCTION ledger_manual(
  p_caller text,
  p_account text,
  p_entry_type text,
  p_amount numeric,
  p_description text,
  p_created_by text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT app_is_admin(p_caller) THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;
  IF p_account NOT IN ('cash','mobile_money') OR p_entry_type NOT IN ('deposit','withdrawal') THEN
    RAISE EXCEPTION 'BAD_ENTRY';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'BAD_AMOUNT';
  END IF;
  INSERT INTO ledger_entries (account, entry_type, amount, description, source, created_by)
  VALUES (p_account, p_entry_type, p_amount,
          COALESCE(NULLIF(trim(p_description), ''),
                   CASE WHEN p_entry_type = 'deposit' THEN 'Manual deposit' ELSE 'Manual withdrawal' END),
          'manual', COALESCE(p_created_by, ''));
END;
$$;

CREATE OR REPLACE FUNCTION close_day(
  p_caller text,
  p_close_date date,
  p_expected_cash numeric,
  p_expected_momo numeric,
  p_actual_cash numeric,
  p_actual_momo numeric,
  p_notes text,
  p_created_by text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing day_closes%ROWTYPE;
  v_admin boolean := app_is_admin(p_caller);
BEGIN
  SELECT * INTO v_existing FROM day_closes WHERE close_date = p_close_date;
  IF FOUND AND v_existing.unlocked_by IS NULL AND NOT v_admin THEN
    RAISE EXCEPTION 'DAY_LOCKED';
  END IF;

  INSERT INTO day_closes (close_date, expected_cash, expected_momo, actual_cash, actual_momo,
                          difference_cash, difference_momo, notes, created_by)
  VALUES (p_close_date, p_expected_cash, p_expected_momo, p_actual_cash, p_actual_momo,
          round(p_actual_cash - p_expected_cash, 2), round(p_actual_momo - p_expected_momo, 2),
          COALESCE(p_notes, ''), COALESCE(p_created_by, ''))
  ON CONFLICT (close_date) DO UPDATE
  SET expected_cash = EXCLUDED.expected_cash,
      expected_momo = EXCLUDED.expected_momo,
      actual_cash = EXCLUDED.actual_cash,
      actual_momo = EXCLUDED.actual_momo,
      difference_cash = EXCLUDED.difference_cash,
      difference_momo = EXCLUDED.difference_momo,
      notes = CASE
        WHEN v_existing.id IS NOT NULL AND v_admin AND v_existing.unlocked_by IS NOT NULL
        THEN EXCLUDED.notes || ' | unlocked by ' || v_existing.unlocked_by || ': ' || COALESCE(v_existing.unlock_note, '')
        ELSE EXCLUDED.notes END,
      unlocked_by = NULL,
      unlock_note = NULL,
      created_by = EXCLUDED.created_by;
END;
$$;

CREATE OR REPLACE FUNCTION unlock_day(p_caller text, p_close_date date, p_note text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT app_is_admin(p_caller) THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;
  UPDATE day_closes
  SET unlocked_by = lower(trim(p_caller)), unlock_note = COALESCE(p_note, '')
  WHERE close_date = p_close_date;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DAY_NOT_FOUND';
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS create_invoice(uuid, text, jsonb);
DROP FUNCTION IF EXISTS settle_customer_debt(uuid, numeric);

REVOKE EXECUTE ON FUNCTION app_login(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_list_users(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_create_user(text, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_update_user(text, uuid, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app_delete_user(text, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION create_invoice(uuid, text, numeric, text, jsonb, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION return_invoice(uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION restock_product(uuid, integer, integer, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION settle_customer_debt(uuid, numeric, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION ledger_manual(text, text, text, numeric, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION close_day(text, date, numeric, numeric, numeric, numeric, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION unlock_day(text, date, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app_login(text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION app_list_users(text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION app_create_user(text, text, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION app_update_user(text, uuid, text, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION app_delete_user(text, uuid) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION create_invoice(uuid, text, numeric, text, jsonb, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION return_invoice(uuid, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION restock_product(uuid, integer, integer, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION settle_customer_debt(uuid, numeric, text, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION ledger_manual(text, text, text, numeric, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION close_day(text, date, numeric, numeric, numeric, numeric, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION unlock_day(text, date, text) TO anon, authenticated;
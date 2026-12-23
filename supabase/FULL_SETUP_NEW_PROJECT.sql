-- =====================================================================
-- Mabyaat ERP — Full Database Setup (All Migrations Combined)
-- =====================================================================

-- >>> 20261219000000_base_schema.sql
/*
# Base ERP tables for fresh Supabase projects

Creates the core business tables (`products`, `customers`, `invoices`,
`invoice_items`, `ledger_entries`) if they do not already exist, so subsequent
upgrade migrations can run cleanly on a brand-new database.
*/

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  selling_price numeric(14,2) NOT NULL DEFAULT 0,
  stock_quantity integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  phone text NOT NULL DEFAULT '',
  unpaid_debt numeric(14,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  payment_type text NOT NULL DEFAULT 'cash',
  total numeric(14,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS invoice_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  product_name text NOT NULL DEFAULT '',
  quantity integer NOT NULL DEFAULT 0,
  unit_price numeric(14,2) NOT NULL DEFAULT 0,
  line_subtotal numeric(14,2) NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_type text NOT NULL CHECK (entry_type IN ('deposit','withdrawal')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  description text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'manual',
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);


-- >>> 20261220003139_erp_cloud_upgrade.sql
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

-- >>> 20261220011922_fix_payment_type_and_delete_invoice.sql
/*
# Fix invoice payment_type constraint + add delete_invoice function

1. Schema fix (no data loss)
- The legacy `payment_type` column on `invoices` is NOT NULL with no default, which breaks
  new invoices that only write the newer `payment_method` column (error 23502).
- Backfill: `payment_type` = `payment_method` for every existing invoice.
- Give `payment_type` a DEFAULT 'cash' so inserts that omit it always succeed.
  The column is kept (NOT dropped) per data-safety rules; the app no longer reads it.

2. New function
- `delete_invoice(p_invoice_id uuid, p_created_by text)`: fully reverses an invoice and
  deletes it. Only admins may call it (checked via app_users role).
  Steps (in one transaction):
  a. Refuse if the invoice was already returned (ALREADY_RETURNED).
  b. Restore stock: for each invoice item, add total_units back to products.stock_units
     and write a `sale_return`-style stock_movements row (movement_type 'stock_in') that
     records the deletion, linking invoice_number and created_by.
  c. Reverse the money side:
     - credit invoices: subtract the invoice total from customers.unpaid_debt (floored at 0)
       and from customers.total_purchases.
     - cash / mobile_money invoices: write a `ledger_entries` withdrawal row for the same
       account, so the treasury balance decreases.
  d. Log an audit note into stock_movements (description includes the invoice number).
  e. Delete the invoice's items, then the invoice row itself.

3. Security / grants
- `delete_invoice` is SECURITY DEFINER, executable by anon + authenticated (the app uses
  an app-level login, not Supabase Auth); it self-checks admin role and raises ADMIN_ONLY
  otherwise.
- No RLS changes; no columns dropped.
*/

-- 1. Backfill + default so inserts that omit payment_type never fail again
UPDATE invoices SET payment_type = payment_method WHERE payment_type IS DISTINCT FROM payment_method;
ALTER TABLE invoices ALTER COLUMN payment_type SET DEFAULT 'cash';

-- 2. Reversing delete function
CREATE OR REPLACE FUNCTION delete_invoice(p_invoice_id uuid, p_created_by text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_invoice invoices%ROWTYPE;
  v_caller_role text;
BEGIN
  SELECT role INTO v_caller_role FROM app_users WHERE username = lower(trim(p_created_by));
  IF v_caller_role IS NULL OR v_caller_role <> 'admin' THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;

  SELECT * INTO v_invoice FROM invoices WHERE id = p_invoice_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND';
  END IF;
  IF v_invoice.returned_at IS NOT NULL THEN
    RAISE EXCEPTION 'ALREADY_RETURNED';
  END IF;

  -- a. Restore stock + movement log
  INSERT INTO stock_movements (product_id, movement_type, packs, units, quantity_units, note,
                               customer_id, invoice_id, invoice_number, created_by)
  SELECT it.product_id, 'stock_in', it.packs, it.units, it.total_units,
         'delete_invoice:' || v_invoice.number, v_invoice.customer_id, v_invoice.id,
         v_invoice.number, p_created_by
  FROM invoice_items it WHERE it.invoice_id = v_invoice.id;

  UPDATE products p
  SET stock_units = p.stock_units + it.total_units
  FROM invoice_items it
  WHERE it.invoice_id = v_invoice.id AND it.product_id = p.id;

  -- b. Reverse money / debt
  IF v_invoice.payment_method = 'credit' THEN
    UPDATE customers
    SET unpaid_debt = GREATEST(unpaid_debt - v_invoice.total, 0),
        total_purchases = GREATEST(total_purchases - v_invoice.total, 0)
    WHERE id = v_invoice.customer_id;
  ELSE
    INSERT INTO ledger_entries (account, entry_type, amount, description, source,
                                invoice_number, customer_id, created_by)
    VALUES (CASE WHEN v_invoice.payment_method = 'cash' THEN 'cash' ELSE 'mobile_money' END,
            'withdrawal', v_invoice.total,
            'invoice_delete:' || v_invoice.number, 'invoice',
            v_invoice.number, v_invoice.customer_id, p_created_by);
  END IF;

  -- c. Delete items then the invoice
  DELETE FROM invoice_items WHERE invoice_id = v_invoice.id;
  DELETE FROM invoices WHERE id = v_invoice.id;
END;
$$;

GRANT EXECUTE ON FUNCTION delete_invoice(uuid, text) TO anon, authenticated;


-- >>> 20261221113416_product_codes_and_partial_payment.sql
/*
# Product codes + Partial Payment support

1. products.product_code
- New integer column `product_code` on `products` (auto-numbered, manually editable).
- Backfilled for existing rows starting at 1001, ordered by created_at (no data lost).
- Next-value helper `next_product_code()` picks MAX(product_code)+1 in the 1000+ range.
- UNIQUE partial index (NULLs allowed so inserts can omit it).

2. invoice_items.product_code (snapshot)
- Integer snapshot of the product code at sale time, backfilled from `products` so
  historical invoices/stock logs can show codes. No data deleted.

3. invoices.paid_amount (partial payment)
- Numeric column, default 0. For cash / mobile_money invoices it equals `total`
  (backfilled). For credit it is 0. Holds the amount collected now on partial invoices.

4. create_invoice(p_paid_amount numeric) — new optional final argument
- Accepts payment method 'partial': validates 0 <= paid < total, records paid_amount,
  adds the PAID portion as a CASH deposit in ledger_entries, and adds the REMAINING
  (total - paid) to the customer's unpaid_debt.
- Credit-limit check for partial/credit uses remaining debt.

5. return_invoice / delete_invoice updated
- Both reverse partial invoices correctly: debt reduction by REMAINING (total - paid),
  refund withdrawal by the PAID amount. delete_invoice re-created in sync.

6. Security
- No RLS changes (existing anon/authenticated policies and full CRUD grants unchanged).
- EXECUTE on the 7-arg create_invoice granted to anon + authenticated, revoked from PUBLIC.
- Safe to re-run: IF NOT EXISTS / guarded backfills.
*/

-- ===== 1. Product codes =====
ALTER TABLE products ADD COLUMN IF NOT EXISTS product_code integer;
ALTER TABLE products ADD COLUMN IF NOT EXISTS product_code integer;

UPDATE products
SET product_code = sub.rn
FROM (
  SELECT id, (1000 + row_number() OVER (ORDER BY created_at, id))::int AS rn
  FROM products
  WHERE product_code IS NULL
) sub
WHERE products.id = sub.id AND products.product_code IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS products_product_code_key ON products(product_code) WHERE product_code IS NOT NULL;

CREATE OR REPLACE FUNCTION next_product_code()
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(MAX(product_code) + 1, 1001)
  FROM products
  WHERE product_code >= 1000;
$$;

GRANT EXECUTE ON FUNCTION next_product_code() TO anon, authenticated;
REVOKE EXECUTE ON FUNCTION next_product_code() FROM PUBLIC;

-- ===== 2. Snapshot code on invoice items =====
ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS product_code integer;

UPDATE invoice_items it
SET product_code = p.product_code
FROM products p
WHERE it.product_id = p.id AND it.product_code IS NULL;

-- ===== 3. Partial payment column =====
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS paid_amount numeric(14,2) NOT NULL DEFAULT 0;

UPDATE invoices SET paid_amount = total
WHERE payment_method IN ('cash','mobile_money') AND paid_amount <> total;

UPDATE invoices SET paid_amount = 0
WHERE payment_method = 'credit' AND paid_amount <> 0;

-- ===== 4. create_invoice with partial payment =====
CREATE OR REPLACE FUNCTION create_invoice(
  p_customer_id uuid,
  p_payment_method text,
  p_discount_percent numeric,
  p_payment_reference text,
  p_items jsonb,
  p_created_by text,
  p_paid_amount numeric DEFAULT NULL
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
  v_paid numeric;
BEGIN
  IF p_payment_method NOT IN ('cash','mobile_money','credit','partial') THEN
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
  END LOOP;

  v_discount_percent := LEAST(GREATEST(COALESCE(p_discount_percent, 0), 0), 100);
  v_discount_amount := round(v_subtotal * v_discount_percent / 100.0, 2);
  v_total := v_subtotal - v_discount_amount;

  -- Resolve the paid portion: full for cash/momo/credit, validated input for partial
  IF p_payment_method = 'partial' THEN
    v_paid := round(COALESCE(p_paid_amount, 0), 2);
    IF v_paid < 0 OR v_paid >= v_total THEN
      RAISE EXCEPTION 'BAD_PARTIAL_AMOUNT:%', v_total;
    END IF;
  ELSIF p_payment_method = 'credit' THEN
    v_paid := 0;
  ELSE
    v_paid := v_total;
  END IF;

  IF (p_payment_method IN ('credit','partial'))
     AND v_customer.credit_limit > 0
     AND v_customer.unpaid_debt + (v_total - v_paid) > v_customer.credit_limit THEN
    RAISE EXCEPTION 'CREDIT_LIMIT:%', v_customer.credit_limit;
  END IF;

  SELECT COALESCE(MAX(number), 0) + 1 INTO v_number FROM invoices;

  INSERT INTO invoices (number, customer_id, customer_name, shop_name, payment_method,
                        payment_reference, subtotal, discount_percent, discount_amount,
                        total, paid_amount, created_by)
  VALUES (v_number, p_customer_id, v_customer.name, v_customer.shop_name, p_payment_method,
          COALESCE(p_payment_reference, ''), v_subtotal, v_discount_percent,
          v_discount_amount, v_total, v_paid, COALESCE(p_created_by, ''))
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

    INSERT INTO invoice_items (invoice_id, product_id, product_name, product_code, packs, units,
                               total_units, tier, unit_price, cost_price, line_subtotal)
    VALUES (v_invoice_id, v_product.id, v_product.name, v_product.product_code, v_packs, v_units,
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
      unpaid_debt = CASE WHEN p_payment_method IN ('credit','partial')
                         THEN unpaid_debt + (v_total - v_paid) ELSE unpaid_debt END
  WHERE id = p_customer_id;

  -- Partial payment: the paid portion always lands in the cash balance
  IF p_payment_method = 'partial' AND v_paid > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source,
                                invoice_number, customer_id, created_by)
    VALUES ('cash', 'deposit', v_paid,
            'INV-' || lpad(v_number::text, 3, '0') || ' — ' || v_customer.name,
            'invoice', v_number, p_customer_id, COALESCE(p_created_by, ''));
  ELSIF p_payment_method IN ('cash','mobile_money') THEN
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

-- ===== 5. Return / delete reverse the paid-vs-remaining split =====
CREATE OR REPLACE FUNCTION return_invoice(p_invoice_id uuid, p_created_by text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice invoices%ROWTYPE;
  v_item invoice_items%ROWTYPE;
  v_remaining numeric;
BEGIN
  SELECT * INTO v_invoice FROM invoices WHERE id = p_invoice_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND';
  END IF;
  IF v_invoice.returned_at IS NOT NULL THEN
    RAISE EXCEPTION 'ALREADY_RETURNED';
  END IF;

  v_remaining := v_invoice.total - v_invoice.paid_amount;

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
      unpaid_debt = CASE WHEN v_remaining > 0
                         THEN GREATEST(unpaid_debt - v_remaining, 0)
                         ELSE unpaid_debt END
  WHERE id = v_invoice.customer_id;

  IF v_invoice.paid_amount > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source,
                                invoice_number, customer_id, created_by)
    VALUES (CASE WHEN v_invoice.payment_method = 'mobile_money' THEN 'mobile_money' ELSE 'cash' END,
            'withdrawal', v_invoice.paid_amount,
            'RETURN INV-' || lpad(v_invoice.number::text, 3, '0') || ' — ' || v_invoice.customer_name,
            'refund', v_invoice.number, v_invoice.customer_id, COALESCE(p_created_by, ''));
  END IF;

  UPDATE invoices SET returned_at = now() WHERE id = p_invoice_id;
END;
$$;

CREATE OR REPLACE FUNCTION delete_invoice(p_invoice_id uuid, p_created_by text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_invoice invoices%ROWTYPE;
  v_caller_role text;
  v_remaining numeric;
BEGIN
  SELECT role INTO v_caller_role FROM app_users WHERE username = lower(trim(p_created_by));
  IF v_caller_role IS NULL OR v_caller_role <> 'admin' THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;

  SELECT * INTO v_invoice FROM invoices WHERE id = p_invoice_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND';
  END IF;
  IF v_invoice.returned_at IS NOT NULL THEN
    RAISE EXCEPTION 'ALREADY_RETURNED';
  END IF;

  v_remaining := v_invoice.total - v_invoice.paid_amount;

  INSERT INTO stock_movements (product_id, movement_type, packs, units, quantity_units, note,
                               customer_id, invoice_id, invoice_number, created_by)
  SELECT it.product_id, 'stock_in', it.packs, it.units, it.total_units,
         'delete_invoice:' || v_invoice.number, v_invoice.customer_id, v_invoice.id,
         v_invoice.number, p_created_by
  FROM invoice_items it WHERE it.invoice_id = v_invoice.id;

  UPDATE products p
  SET stock_units = p.stock_units + it.total_units
  FROM invoice_items it
  WHERE it.invoice_id = v_invoice.id AND it.product_id = p.id;

  IF v_remaining > 0 THEN
    UPDATE customers
    SET unpaid_debt = GREATEST(unpaid_debt - v_remaining, 0),
        total_purchases = GREATEST(total_purchases - v_invoice.total, 0)
    WHERE id = v_invoice.customer_id;
  ELSE
    UPDATE customers
    SET total_purchases = GREATEST(total_purchases - v_invoice.total, 0)
    WHERE id = v_invoice.customer_id;
  END IF;

  IF v_invoice.paid_amount > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source,
                                invoice_number, customer_id, created_by)
    VALUES (CASE WHEN v_invoice.payment_method = 'mobile_money' THEN 'mobile_money' ELSE 'cash' END,
            'withdrawal', v_invoice.paid_amount,
            'invoice_delete:' || v_invoice.number, 'invoice',
            v_invoice.number, v_invoice.customer_id, p_created_by);
  END IF;

  DELETE FROM invoice_items WHERE invoice_id = v_invoice.id;
  DELETE FROM invoices WHERE id = v_invoice.id;
END;
$$;

REVOKE EXECUTE ON FUNCTION create_invoice(uuid, text, numeric, text, jsonb, text, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION create_invoice(uuid, text, numeric, text, jsonb, text, numeric) TO anon, authenticated;


-- >>> 20261221114602_company_settings_and_single_session.sql
/*
# Company settings, numbered official documents, single active session

1. New table `company_settings` (singleton row id = 1)
- Columns: name_ar, name_en, address, phone1, phone2, footer_note (all text, default '').
- Default row inserted (ON CONFLICT DO NOTHING). Admin edits it through an RPC.
- RLS enabled; SELECT open to anon+authenticated (documents need it on print);
  writes go ONLY through `update_company_settings(...)` which checks admin role
  via app_is_admin — no UPDATE grant on the table itself.

2. Single Active Session enforcement
- `app_users.session_token` text column added (NULL-able, no data lost).
- `app_login` now generates a fresh random token (pgcrypto gen_random_bytes) on every
  successful login, stores it on the user row, and returns it to the caller.
- New `app_check_session(p_username, p_token)` RPC: returns true only when the token
  matches the latest login. The web app polls it every 10 s and on tab navigation and
  force-logs-out stale sessions ("logged in from another device").
- No passwords or hashes are exposed; only the caller's own token comparison.

3. Existing numbered collection receipts (REC-001…) and ledger deposits are unchanged;
   the new collect-payment flow reuses `settle_customer_debt`.

4. Security
- EXECUTE on app_check_session and update_company_settings granted to anon +
  authenticated, revoked from PUBLIC (both self-check role/credentials).
- Grants on company_settings: SELECT for anon+authenticated only.
- Safe to re-run: IF NOT EXISTS / ON CONFLICT guards; nothing dropped or deleted.
*/

-- ===== 1. Company settings (singleton) =====
CREATE TABLE IF NOT EXISTS company_settings (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  name_ar text NOT NULL DEFAULT '',
  name_en text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  phone1 text NOT NULL DEFAULT '',
  phone2 text NOT NULL DEFAULT '',
  footer_note text NOT NULL DEFAULT ''
);

INSERT INTO company_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "company_settings_select" ON company_settings;
CREATE POLICY "company_settings_select" ON company_settings
FOR SELECT TO anon, authenticated USING (true);

GRANT SELECT ON company_settings TO anon, authenticated;

CREATE OR REPLACE FUNCTION update_company_settings(
  p_caller text,
  p_name_ar text,
  p_name_en text,
  p_address text,
  p_phone1 text,
  p_phone2 text,
  p_footer_note text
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
  UPDATE company_settings
  SET name_ar = COALESCE(p_name_ar, ''),
      name_en = COALESCE(p_name_en, ''),
      address = COALESCE(p_address, ''),
      phone1 = COALESCE(p_phone1, ''),
      phone2 = COALESCE(p_phone2, ''),
      footer_note = COALESCE(p_footer_note, '')
  WHERE id = 1;
END;
$$;

REVOKE EXECUTE ON FUNCTION update_company_settings(text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION update_company_settings(text, text, text, text, text, text, text) TO anon, authenticated;

-- ===== 2. Single active session =====
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS session_token text;

CREATE OR REPLACE FUNCTION app_login(p_username text, p_password_hash text)
RETURNS app_users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user app_users%ROWTYPE;
  v_token text;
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
  v_token := encode(gen_random_bytes(32), 'hex');
  UPDATE app_users SET session_token = v_token WHERE id = v_user.id;
  v_user.session_token := v_token;
  RETURN v_user;
END;
$$;

CREATE OR REPLACE FUNCTION app_check_session(p_username text, p_token text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_stored text;
BEGIN
  IF p_username IS NULL OR p_token IS NULL THEN
    RETURN false;
  END IF;
  SELECT session_token INTO v_stored FROM app_users WHERE username = lower(trim(p_username));
  RETURN v_stored IS NOT NULL AND v_stored = p_token;
END;
$$;

REVOKE EXECUTE ON FUNCTION app_check_session(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_check_session(text, text) TO anon, authenticated;


-- >>> 20261222150000_audit_fixes_and_hardening.sql
/*
# Audit fixes, concurrency safety, and logout hardening

1. Fixes
- Drops the legacy 6-arg `create_invoice` overload so calls without `p_paid_amount`
  never hit PostgREST/Postgres overload ambiguity.
- Adds `SET search_path = public` to `delete_invoice` for SECURITY DEFINER safety.
- Uses transaction-scoped advisory locks (`pg_advisory_xact_lock`) when assigning
  sequential invoice and collection receipt numbers, preventing duplicate key
  collisions when two devices submit at the same time.
- Adds `app_logout(p_username, p_token)` to invalidate the stored session_token
  on explicit sign-out.
- Records `stock_movements.movement_type = 'sale_return'` and `ledger_entries.source = 'refund'`
  when deleting an invoice, keeping reports and movement logs consistent.

2. Notes on further security hardening
- Because this app currently uses custom table-level auth (app_users) over the
  Supabase anon key, consider migrating to Supabase Auth (JWT + real per-user
  RLS policies) before exposing the app to the public internet.
- Safe to re-run (idempotent).
*/

-- 1. Drop legacy 6-arg overload of create_invoice
DROP FUNCTION IF EXISTS create_invoice(uuid, text, numeric, text, jsonb, text);

-- 2. Add app_logout RPC
CREATE OR REPLACE FUNCTION app_logout(p_username text, p_token text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_username IS NULL OR p_token IS NULL THEN
    RETURN;
  END IF;
  UPDATE app_users
  SET session_token = NULL
  WHERE username = lower(trim(p_username))
    AND session_token = p_token;
END;
$$;

REVOKE EXECUTE ON FUNCTION app_logout(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_logout(text, text) TO anon, authenticated;

-- 3. Harden create_invoice with advisory lock for sequential numbering
CREATE OR REPLACE FUNCTION create_invoice(
  p_customer_id uuid,
  p_payment_method text,
  p_discount_percent numeric,
  p_payment_reference text,
  p_items jsonb,
  p_created_by text,
  p_paid_amount numeric DEFAULT NULL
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
  v_paid numeric;
BEGIN
  IF p_payment_method NOT IN ('cash','mobile_money','credit','partial') THEN
    RAISE EXCEPTION 'BAD_PAYMENT_METHOD';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ITEMS';
  END IF;
  SELECT * INTO v_customer FROM customers WHERE id = p_customer_id FOR UPDATE;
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
    SELECT * INTO v_product FROM products WHERE id = (v_item->>'product_id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND';
    END IF;
    v_total_units := v_packs * v_product.units_per_pack + v_units;
    IF v_product.stock_units < v_total_units THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK:%:%', v_product.name, v_product.stock_units;
    END IF;
    v_subtotal := v_subtotal + round(v_total_units * v_unit_price, 2);
  END LOOP;

  v_discount_percent := LEAST(GREATEST(COALESCE(p_discount_percent, 0), 0), 100);
  v_discount_amount := round(v_subtotal * v_discount_percent / 100.0, 2);
  v_total := v_subtotal - v_discount_amount;

  IF p_payment_method = 'partial' THEN
    v_paid := round(COALESCE(p_paid_amount, 0), 2);
    IF v_paid <= 0 OR v_paid >= v_total THEN
      RAISE EXCEPTION 'BAD_PARTIAL_AMOUNT:%', v_total;
    END IF;
  ELSIF p_payment_method = 'credit' THEN
    v_paid := 0;
  ELSE
    v_paid := v_total;
  END IF;

  IF (p_payment_method IN ('credit','partial'))
     AND v_customer.credit_limit > 0
     AND v_customer.unpaid_debt + (v_total - v_paid) > v_customer.credit_limit THEN
    RAISE EXCEPTION 'CREDIT_LIMIT:%', v_customer.credit_limit;
  END IF;

  -- Serialize invoice numbering within this transaction
  PERFORM pg_advisory_xact_lock(71001001);
  SELECT COALESCE(MAX(number), 0) + 1 INTO v_number FROM invoices;

  INSERT INTO invoices (number, customer_id, customer_name, shop_name, payment_method,
                        payment_reference, subtotal, discount_percent, discount_amount,
                        total, paid_amount, created_by)
  VALUES (v_number, p_customer_id, v_customer.name, v_customer.shop_name, p_payment_method,
          COALESCE(p_payment_reference, ''), v_subtotal, v_discount_percent,
          v_discount_amount, v_total, v_paid, COALESCE(p_created_by, ''))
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

    INSERT INTO invoice_items (invoice_id, product_id, product_name, product_code, packs, units,
                               total_units, tier, unit_price, cost_price, line_subtotal)
    VALUES (v_invoice_id, v_product.id, v_product.name, v_product.product_code, v_packs, v_units,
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
      unpaid_debt = CASE WHEN p_payment_method IN ('credit','partial')
                         THEN unpaid_debt + (v_total - v_paid) ELSE unpaid_debt END
  WHERE id = p_customer_id;

  IF p_payment_method = 'partial' AND v_paid > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source,
                                invoice_number, customer_id, created_by)
    VALUES ('cash', 'deposit', v_paid,
            'INV-' || lpad(v_number::text, 3, '0') || ' — ' || v_customer.name,
            'invoice', v_number, p_customer_id, COALESCE(p_created_by, ''));
  ELSIF p_payment_method IN ('cash','mobile_money') THEN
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

REVOKE EXECUTE ON FUNCTION create_invoice(uuid, text, numeric, text, jsonb, text, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION create_invoice(uuid, text, numeric, text, jsonb, text, numeric) TO anon, authenticated;

-- 4. Harden settle_customer_debt with advisory lock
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
  SELECT * INTO v_customer FROM customers WHERE id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_FOUND';
  END IF;
  IF v_customer.unpaid_debt < p_amount THEN
    RAISE EXCEPTION 'AMOUNT_EXCEEDS_DEBT:%', v_customer.unpaid_debt;
  END IF;

  PERFORM pg_advisory_xact_lock(71001002);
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

REVOKE EXECUTE ON FUNCTION settle_customer_debt(uuid, numeric, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION settle_customer_debt(uuid, numeric, text, text, text) TO anon, authenticated;

-- 5. Harden delete_invoice (search_path + proper movement/ledger source)
CREATE OR REPLACE FUNCTION delete_invoice(p_invoice_id uuid, p_created_by text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice invoices%ROWTYPE;
  v_caller_role text;
  v_remaining numeric;
BEGIN
  SELECT role INTO v_caller_role FROM app_users WHERE username = lower(trim(p_created_by));
  IF v_caller_role IS NULL OR v_caller_role <> 'admin' THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;

  SELECT * INTO v_invoice FROM invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND';
  END IF;
  IF v_invoice.returned_at IS NOT NULL THEN
    RAISE EXCEPTION 'ALREADY_RETURNED';
  END IF;

  v_remaining := v_invoice.total - v_invoice.paid_amount;

  INSERT INTO stock_movements (product_id, movement_type, packs, units, quantity_units, note,
                               customer_id, invoice_id, invoice_number, created_by)
  SELECT it.product_id, 'sale_return', it.packs, it.units, it.total_units,
         'delete_invoice:' || v_invoice.number, v_invoice.customer_id, v_invoice.id,
         v_invoice.number, p_created_by
  FROM invoice_items it WHERE it.invoice_id = v_invoice.id;

  UPDATE products p
  SET stock_units = p.stock_units + it.total_units
  FROM invoice_items it
  WHERE it.invoice_id = v_invoice.id AND it.product_id = p.id;

  UPDATE customers
  SET unpaid_debt = CASE WHEN v_remaining > 0
                         THEN GREATEST(unpaid_debt - v_remaining, 0)
                         ELSE unpaid_debt END,
      total_purchases = GREATEST(total_purchases - v_invoice.total, 0)
  WHERE id = v_invoice.customer_id;

  IF v_invoice.paid_amount > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source,
                                invoice_number, customer_id, created_by)
    VALUES (CASE WHEN v_invoice.payment_method = 'mobile_money' THEN 'mobile_money' ELSE 'cash' END,
            'withdrawal', v_invoice.paid_amount,
            'invoice_delete:' || v_invoice.number, 'refund',
            v_invoice.number, v_invoice.customer_id, p_created_by);
  END IF;

  DELETE FROM invoice_items WHERE invoice_id = v_invoice.id;
  DELETE FROM invoices WHERE id = v_invoice.id;
END;
$$;

REVOKE EXECUTE ON FUNCTION delete_invoice(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION delete_invoice(uuid, text) TO anon, authenticated;


-- >>> 20261222183000_allow_two_sessions.sql
/*
# Allow up to 2 concurrent active sessions per user (e.g. Computer + Phone)

1. Changes
- Adds `session_tokens text[] NOT NULL DEFAULT '{}'` to `app_users` to store
  active session tokens per user (capped at the 2 most recent logins).
- Backfills `session_tokens` from any existing `session_token` value so signed-in
  users are not logged out.
- Updates `app_login(p_username, p_password_hash)` to append the new token and
  keep only the latest 2 active tokens. If a 3rd device signs in, the oldest
  session expires.
- Updates `app_check_session(p_username, p_token)` to return true if the token
  is in `session_tokens` (or matches legacy `session_token`).
- Updates `app_logout(p_username, p_token)` to remove ONLY the signing-out
  device's token, leaving the other device logged in.

2. Notes
- Safe to re-run (idempotent).
- Keeps `session_token` column updated with the latest login for backward compatibility.
*/

ALTER TABLE app_users
  ADD COLUMN IF NOT EXISTS session_tokens text[] NOT NULL DEFAULT '{}';

UPDATE app_users
SET session_tokens = ARRAY[session_token]
WHERE session_token IS NOT NULL
  AND session_token <> ''
  AND COALESCE(array_length(session_tokens, 1), 0) = 0;

CREATE OR REPLACE FUNCTION app_login(p_username text, p_password_hash text)
RETURNS app_users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user app_users%ROWTYPE;
  v_token text;
  v_tokens text[];
  v_len integer;
BEGIN
  IF p_username IS NULL OR p_password_hash IS NULL THEN
    RAISE EXCEPTION 'MISSING_CREDENTIALS';
  END IF;
  SELECT * INTO v_user FROM app_users
    WHERE username = lower(trim(p_username))
      AND password_hash = p_password_hash
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_CREDENTIALS';
  END IF;

  v_token := encode(gen_random_bytes(32), 'hex');
  v_tokens := array_append(COALESCE(v_user.session_tokens, '{}'::text[]), v_token);
  v_len := COALESCE(array_length(v_tokens, 1), 0);

  -- Keep only the 2 most recent active sessions (e.g. Computer + Phone)
  IF v_len > 2 THEN
    v_tokens := v_tokens[(v_len - 1):v_len];
  END IF;

  UPDATE app_users
  SET session_token = v_token,
      session_tokens = v_tokens
  WHERE id = v_user.id;

  v_user.session_token := v_token;
  v_user.session_tokens := v_tokens;
  RETURN v_user;
END;
$$;

CREATE OR REPLACE FUNCTION app_check_session(p_username text, p_token text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_stored_token text;
  v_stored_tokens text[];
BEGIN
  IF p_username IS NULL OR p_token IS NULL OR p_token = '' THEN
    RETURN false;
  END IF;
  SELECT session_token, session_tokens
    INTO v_stored_token, v_stored_tokens
  FROM app_users
  WHERE username = lower(trim(p_username));

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  RETURN (p_token = ANY(COALESCE(v_stored_tokens, '{}'::text[])))
      OR (v_stored_token IS NOT NULL AND v_stored_token = p_token);
END;
$$;

CREATE OR REPLACE FUNCTION app_logout(p_username text, p_token text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tokens text[];
BEGIN
  IF p_username IS NULL OR p_token IS NULL OR p_token = '' THEN
    RETURN;
  END IF;

  SELECT array_remove(COALESCE(session_tokens, '{}'::text[]), p_token)
    INTO v_tokens
  FROM app_users
  WHERE username = lower(trim(p_username))
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE app_users
  SET session_tokens = COALESCE(v_tokens, '{}'::text[]),
      session_token = CASE
        WHEN session_token = p_token THEN
          CASE WHEN COALESCE(array_length(v_tokens, 1), 0) > 0
               THEN v_tokens[array_length(v_tokens, 1)]
               ELSE NULL
          END
        ELSE session_token
      END
  WHERE username = lower(trim(p_username));
END;
$$;

REVOKE EXECUTE ON FUNCTION app_login(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_login(text, text) TO anon, authenticated;

REVOKE EXECUTE ON FUNCTION app_check_session(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_check_session(text, text) TO anon, authenticated;

REVOKE EXECUTE ON FUNCTION app_logout(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_logout(text, text) TO anon, authenticated;


-- >>> 20261222210000_realtime_offline_ledger_reset.sql
/*
# Realtime, Offline Idempotency (client_ref), Ledger Edit/Delete, and Data Reset

1. Offline Idempotency
- Adds `client_ref text` with a UNIQUE partial index to `invoices` and
  `collection_receipts` so offline-queued operations retried after reconnect
  never create duplicate rows.
- Updates `create_invoice(..., p_client_ref text DEFAULT NULL)` and
  `settle_customer_debt(..., p_client_ref text DEFAULT NULL)` to return the
  existing record when `p_client_ref` was already processed.

2. Ledger Manual Entry Edit & Delete (Admin-only)
- `ledger_update_manual(p_caller, p_id, p_account, p_entry_type, p_amount, p_description)`
- `ledger_delete_manual(p_caller, p_id)`
- Both enforce `app_is_admin(p_caller)` and restrict changes to `source = 'manual'`
  entries so invoice/refund/settlement audit entries remain protected.

3. Reset Business Data (Admin-only)
- `reset_business_data(p_caller, p_include_catalog boolean DEFAULT false)`
  Clears transactional tables (`invoice_items`, `invoices`, `stock_movements`,
  `collection_receipts`, `ledger_entries`, `day_closes`) and resets customer
  balances (`total_purchases = 0`, `unpaid_debt = 0`). When `p_include_catalog`
  is true, also clears `products` and `customers`. Keeps `app_users` and
  `company_settings` intact.

4. Supabase Realtime
- Adds business tables to `supabase_realtime` publication so connected devices
  receive live updates automatically.
*/

-- ===== 1. Offline idempotency (client_ref) =====
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS client_ref text;
CREATE UNIQUE INDEX IF NOT EXISTS invoices_client_ref_key
  ON invoices(client_ref) WHERE client_ref IS NOT NULL;

ALTER TABLE collection_receipts ADD COLUMN IF NOT EXISTS client_ref text;
CREATE UNIQUE INDEX IF NOT EXISTS collection_receipts_client_ref_key
  ON collection_receipts(client_ref) WHERE client_ref IS NOT NULL;

-- Drop old 7-arg create_invoice & 5-arg settle_customer_debt to avoid overload ambiguity
DROP FUNCTION IF EXISTS create_invoice(uuid, text, numeric, text, jsonb, text, numeric);
DROP FUNCTION IF EXISTS settle_customer_debt(uuid, numeric, text, text, text);

CREATE OR REPLACE FUNCTION create_invoice(
  p_customer_id uuid,
  p_payment_method text,
  p_discount_percent numeric,
  p_payment_reference text,
  p_items jsonb,
  p_created_by text,
  p_paid_amount numeric DEFAULT NULL,
  p_client_ref text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing_id uuid;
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
  v_paid numeric;
BEGIN
  IF p_client_ref IS NOT NULL AND length(trim(p_client_ref)) > 0 THEN
    SELECT id INTO v_existing_id FROM invoices WHERE client_ref = trim(p_client_ref);
    IF FOUND THEN
      RETURN v_existing_id;
    END IF;
  END IF;

  IF p_payment_method NOT IN ('cash','mobile_money','credit','partial') THEN
    RAISE EXCEPTION 'BAD_PAYMENT_METHOD';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ITEMS';
  END IF;
  SELECT * INTO v_customer FROM customers WHERE id = p_customer_id FOR UPDATE;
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
    SELECT * INTO v_product FROM products WHERE id = (v_item->>'product_id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND';
    END IF;
    v_total_units := v_packs * v_product.units_per_pack + v_units;
    IF v_product.stock_units < v_total_units THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK:%:%', v_product.name, v_product.stock_units;
    END IF;
    v_subtotal := v_subtotal + round(v_total_units * v_unit_price, 2);
  END LOOP;

  v_discount_percent := LEAST(GREATEST(COALESCE(p_discount_percent, 0), 0), 100);
  v_discount_amount := round(v_subtotal * v_discount_percent / 100.0, 2);
  v_total := v_subtotal - v_discount_amount;

  IF p_payment_method = 'partial' THEN
    v_paid := round(COALESCE(p_paid_amount, 0), 2);
    IF v_paid <= 0 OR v_paid >= v_total THEN
      RAISE EXCEPTION 'BAD_PARTIAL_AMOUNT:%', v_total;
    END IF;
  ELSIF p_payment_method = 'credit' THEN
    v_paid := 0;
  ELSE
    v_paid := v_total;
  END IF;

  IF (p_payment_method IN ('credit','partial'))
     AND v_customer.credit_limit > 0
     AND v_customer.unpaid_debt + (v_total - v_paid) > v_customer.credit_limit THEN
    RAISE EXCEPTION 'CREDIT_LIMIT:%', v_customer.credit_limit;
  END IF;

  PERFORM pg_advisory_xact_lock(71001001);
  SELECT COALESCE(MAX(number), 0) + 1 INTO v_number FROM invoices;

  INSERT INTO invoices (number, customer_id, customer_name, shop_name, payment_method,
                        payment_reference, subtotal, discount_percent, discount_amount,
                        total, paid_amount, created_by, client_ref)
  VALUES (v_number, p_customer_id, v_customer.name, v_customer.shop_name, p_payment_method,
          COALESCE(p_payment_reference, ''), v_subtotal, v_discount_percent,
          v_discount_amount, v_total, v_paid, COALESCE(p_created_by, ''),
          NULLIF(trim(COALESCE(p_client_ref, '')), ''))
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

    INSERT INTO invoice_items (invoice_id, product_id, product_name, product_code, packs, units,
                               total_units, tier, unit_price, cost_price, line_subtotal)
    VALUES (v_invoice_id, v_product.id, v_product.name, v_product.product_code, v_packs, v_units,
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
      unpaid_debt = CASE WHEN p_payment_method IN ('credit','partial')
                         THEN unpaid_debt + (v_total - v_paid) ELSE unpaid_debt END
  WHERE id = p_customer_id;

  IF p_payment_method = 'partial' AND v_paid > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source,
                                invoice_number, customer_id, created_by)
    VALUES ('cash', 'deposit', v_paid,
            'INV-' || lpad(v_number::text, 3, '0') || ' — ' || v_customer.name,
            'invoice', v_number, p_customer_id, COALESCE(p_created_by, ''));
  ELSIF p_payment_method IN ('cash','mobile_money') THEN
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

REVOKE EXECUTE ON FUNCTION create_invoice(uuid, text, numeric, text, jsonb, text, numeric, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION create_invoice(uuid, text, numeric, text, jsonb, text, numeric, text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION settle_customer_debt(
  p_customer_id uuid,
  p_amount numeric,
  p_method text,
  p_note text,
  p_created_by text,
  p_client_ref text DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing_no integer;
  v_customer customers%ROWTYPE;
  v_number integer;
BEGIN
  IF p_client_ref IS NOT NULL AND length(trim(p_client_ref)) > 0 THEN
    SELECT number INTO v_existing_no FROM collection_receipts WHERE client_ref = trim(p_client_ref);
    IF FOUND THEN
      RETURN v_existing_no;
    END IF;
  END IF;

  IF p_method NOT IN ('cash','mobile_money') THEN
    RAISE EXCEPTION 'BAD_METHOD';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'BAD_AMOUNT';
  END IF;
  SELECT * INTO v_customer FROM customers WHERE id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_FOUND';
  END IF;
  IF v_customer.unpaid_debt < p_amount THEN
    RAISE EXCEPTION 'AMOUNT_EXCEEDS_DEBT:%', v_customer.unpaid_debt;
  END IF;

  PERFORM pg_advisory_xact_lock(71001002);
  SELECT COALESCE(MAX(number), 0) + 1 INTO v_number FROM collection_receipts;

  UPDATE customers SET unpaid_debt = unpaid_debt - p_amount WHERE id = p_customer_id;

  INSERT INTO collection_receipts (number, customer_id, amount, method, note, created_by, client_ref)
  VALUES (v_number, p_customer_id, p_amount, p_method, COALESCE(p_note, ''),
          COALESCE(p_created_by, ''), NULLIF(trim(COALESCE(p_client_ref, '')), ''));

  INSERT INTO ledger_entries (account, entry_type, amount, description, source,
                              customer_id, created_by)
  VALUES (CASE WHEN p_method = 'cash' THEN 'cash' ELSE 'mobile_money' END,
          'deposit', p_amount,
          'Collection #' || lpad(v_number::text, 3, '0') || ' — ' || v_customer.name,
          'debt_settlement', p_customer_id, COALESCE(p_created_by, ''));

  RETURN v_number;
END;
$$;

REVOKE EXECUTE ON FUNCTION settle_customer_debt(uuid, numeric, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION settle_customer_debt(uuid, numeric, text, text, text, text) TO anon, authenticated;

-- ===== 2. Ledger manual entry edit & delete (Admin-only) =====
CREATE OR REPLACE FUNCTION ledger_update_manual(
  p_caller text,
  p_id uuid,
  p_account text,
  p_entry_type text,
  p_amount numeric,
  p_description text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_source text;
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
  SELECT source INTO v_source FROM ledger_entries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTRY_NOT_FOUND';
  END IF;
  IF v_source <> 'manual' THEN
    RAISE EXCEPTION 'MANUAL_ONLY';
  END IF;
  UPDATE ledger_entries
  SET account = p_account,
      entry_type = p_entry_type,
      amount = p_amount,
      description = COALESCE(NULLIF(trim(p_description), ''),
                             CASE WHEN p_entry_type = 'deposit' THEN 'Manual deposit' ELSE 'Manual withdrawal' END)
  WHERE id = p_id;
END;
$$;

CREATE OR REPLACE FUNCTION ledger_delete_manual(p_caller text, p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_source text;
BEGIN
  IF NOT app_is_admin(p_caller) THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;
  SELECT source INTO v_source FROM ledger_entries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTRY_NOT_FOUND';
  END IF;
  IF v_source <> 'manual' THEN
    RAISE EXCEPTION 'MANUAL_ONLY';
  END IF;
  DELETE FROM ledger_entries WHERE id = p_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION ledger_update_manual(text, uuid, text, text, numeric, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_update_manual(text, uuid, text, text, numeric, text) TO anon, authenticated;

REVOKE EXECUTE ON FUNCTION ledger_delete_manual(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_delete_manual(text, uuid) TO anon, authenticated;

-- ===== 3. Reset business data (Admin-only) =====
CREATE OR REPLACE FUNCTION reset_business_data(
  p_caller text,
  p_include_catalog boolean DEFAULT false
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

  DELETE FROM stock_movements;
  DELETE FROM invoice_items;
  DELETE FROM invoices;
  DELETE FROM collection_receipts;
  DELETE FROM ledger_entries;
  DELETE FROM day_closes;

  IF p_include_catalog THEN
    DELETE FROM products;
    DELETE FROM customers;
  ELSE
    UPDATE customers SET total_purchases = 0, unpaid_debt = 0;
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION reset_business_data(text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reset_business_data(text, boolean) TO anon, authenticated;

-- ===== 4. Enable Supabase Realtime on core tables =====
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'products',
    'customers',
    'invoices',
    'invoice_items',
    'stock_movements',
    'collection_receipts',
    'ledger_entries',
    'day_closes',
    'company_settings'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE %I', t);
    END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';


-- >>> 20261223160000_mixed_payments_partial_returns_expenses.sql
/*
# Mixed/Partial Payments, Partial Item Returns, Expense Categories & Balance Guards

1. Schema additions (all idempotent)
- `invoices`: `paid_cash`, `paid_momo` numeric(14,2) DEFAULT 0 (backfilled).
- `invoice_items`: `returned_units` integer DEFAULT 0.
- `ledger_entries`: `category` text DEFAULT 'other' ('operating_expense' | 'personal_withdrawal' | 'capital' | 'other').
- `day_closes`: `opening_cash`, `opening_momo` numeric(14,2) DEFAULT 0.

2. Functions updated/added (atomic, SECURITY DEFINER, search_path = public)
- `create_invoice`: supports `cash`, `mobile_money`, `credit`, `partial`/`mixed` with independent `p_paid_cash` and `p_paid_momo`, separate ledger deposits, strict stock check, advisory lock numbering, `client_ref` idempotency.
- `return_invoice_items`: partial or full item-level sales return, restores stock, logs stock_movements, reduces debt first then refunds excess cash/momo, marks `returned_at` when fully returned.
- `return_invoice` / `delete_invoice`: updated to reverse `paid_cash` & `paid_momo` separately and only unreturned units.
- `ledger_manual` / `ledger_update_manual`: adds `p_category` and prevents withdrawals exceeding the account's available balance (`INSUFFICIENT_BALANCE`).
- `close_day`: accepts `p_opening_cash` and `p_opening_momo`.
*/

-- ===== 1. Schema additions =====
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS paid_cash numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS paid_momo numeric(14,2) NOT NULL DEFAULT 0;

UPDATE invoices SET paid_cash = total, paid_momo = 0
WHERE payment_method = 'cash' AND paid_cash = 0 AND paid_momo = 0 AND total > 0;

UPDATE invoices SET paid_momo = total, paid_cash = 0
WHERE payment_method = 'mobile_money' AND paid_cash = 0 AND paid_momo = 0 AND total > 0;

UPDATE invoices SET paid_cash = paid_amount, paid_momo = 0
WHERE payment_method = 'partial' AND paid_cash = 0 AND paid_momo = 0 AND paid_amount > 0;

ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS returned_units integer NOT NULL DEFAULT 0;

ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'other';
ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_category_check;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_category_check
  CHECK (category IN ('operating_expense','personal_withdrawal','capital','other'));

ALTER TABLE day_closes ADD COLUMN IF NOT EXISTS opening_cash numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE day_closes ADD COLUMN IF NOT EXISTS opening_momo numeric(14,2) NOT NULL DEFAULT 0;

-- ===== 2. create_invoice (mixed cash + mobile money + credit) =====
DROP FUNCTION IF EXISTS create_invoice(uuid, text, numeric, text, jsonb, text, numeric, text);

CREATE OR REPLACE FUNCTION create_invoice(
  p_customer_id uuid,
  p_payment_method text,
  p_discount_percent numeric,
  p_payment_reference text,
  p_items jsonb,
  p_created_by text,
  p_paid_amount numeric DEFAULT NULL,
  p_client_ref text DEFAULT NULL,
  p_paid_cash numeric DEFAULT NULL,
  p_paid_momo numeric DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing_id uuid;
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
  v_paid_cash numeric := 0;
  v_paid_momo numeric := 0;
  v_paid numeric := 0;
  v_method text;
BEGIN
  IF p_client_ref IS NOT NULL AND length(trim(p_client_ref)) > 0 THEN
    SELECT id INTO v_existing_id FROM invoices WHERE client_ref = trim(p_client_ref);
    IF FOUND THEN
      RETURN v_existing_id;
    END IF;
  END IF;

  v_method := CASE WHEN p_payment_method = 'mixed' THEN 'partial' ELSE p_payment_method END;
  IF v_method NOT IN ('cash','mobile_money','credit','partial') THEN
    RAISE EXCEPTION 'BAD_PAYMENT_METHOD';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ITEMS';
  END IF;

  SELECT * INTO v_customer FROM customers WHERE id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_FOUND';
  END IF;

  -- First pass: validate stock & compute subtotal (locks product rows)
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
    SELECT * INTO v_product FROM products WHERE id = (v_item->>'product_id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND';
    END IF;
    v_total_units := v_packs * v_product.units_per_pack + v_units;
    IF v_product.stock_units < v_total_units THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK:%:%', v_product.name, v_product.stock_units;
    END IF;
    v_subtotal := v_subtotal + round(v_total_units * v_unit_price, 2);
  END LOOP;

  v_discount_percent := LEAST(GREATEST(COALESCE(p_discount_percent, 0), 0), 100);
  v_discount_amount := round(v_subtotal * v_discount_percent / 100.0, 2);
  v_total := v_subtotal - v_discount_amount;

  IF v_method = 'cash' THEN
    v_paid_cash := v_total;
    v_paid_momo := 0;
  ELSIF v_method = 'mobile_money' THEN
    v_paid_cash := 0;
    v_paid_momo := v_total;
  ELSIF v_method = 'credit' THEN
    v_paid_cash := 0;
    v_paid_momo := 0;
  ELSE
    -- partial / mixed
    IF p_paid_cash IS NOT NULL OR p_paid_momo IS NOT NULL THEN
      v_paid_cash := round(GREATEST(COALESCE(p_paid_cash, 0), 0), 2);
      v_paid_momo := round(GREATEST(COALESCE(p_paid_momo, 0), 0), 2);
    ELSE
      v_paid_cash := round(GREATEST(COALESCE(p_paid_amount, 0), 0), 2);
      v_paid_momo := 0;
    END IF;
    v_paid := v_paid_cash + v_paid_momo;
    IF v_paid < 0 OR v_paid > v_total THEN
      RAISE EXCEPTION 'BAD_PARTIAL_AMOUNT:%', v_total;
    END IF;
  END IF;

  v_paid := v_paid_cash + v_paid_momo;

  IF (v_total - v_paid) > 0
     AND v_customer.credit_limit > 0
     AND v_customer.unpaid_debt + (v_total - v_paid) > v_customer.credit_limit THEN
    RAISE EXCEPTION 'CREDIT_LIMIT:%', v_customer.credit_limit;
  END IF;

  PERFORM pg_advisory_xact_lock(71001001);
  SELECT COALESCE(MAX(number), 0) + 1 INTO v_number FROM invoices;

  INSERT INTO invoices (number, customer_id, customer_name, shop_name, payment_method,
                        payment_reference, subtotal, discount_percent, discount_amount,
                        total, paid_amount, paid_cash, paid_momo, created_by, client_ref)
  VALUES (v_number, p_customer_id, v_customer.name, v_customer.shop_name, v_method,
          COALESCE(p_payment_reference, ''), v_subtotal, v_discount_percent,
          v_discount_amount, v_total, v_paid, v_paid_cash, v_paid_momo,
          COALESCE(p_created_by, ''), NULLIF(trim(COALESCE(p_client_ref, '')), ''))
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

    INSERT INTO invoice_items (invoice_id, product_id, product_name, product_code, packs, units,
                               total_units, returned_units, tier, unit_price, cost_price, line_subtotal)
    VALUES (v_invoice_id, v_product.id, v_product.name, v_product.product_code, v_packs, v_units,
            v_total_units, 0, v_tier, v_unit_price, v_product.cost_price, v_line_subtotal);

    UPDATE products SET stock_units = stock_units - v_total_units WHERE id = v_product.id;

    INSERT INTO stock_movements (product_id, movement_type, packs, units, quantity_units,
                                 note, customer_id, invoice_id, invoice_number, created_by)
    VALUES (v_product.id, 'sale', v_packs, v_units, v_total_units,
            'INV-' || lpad(v_number::text, 3, '0'), p_customer_id, v_invoice_id, v_number,
            COALESCE(p_created_by, ''));
  END LOOP;

  UPDATE customers
  SET total_purchases = total_purchases + v_total,
      unpaid_debt = unpaid_debt + (v_total - v_paid)
  WHERE id = p_customer_id;

  -- Separate ledger deposit entries per payment method
  IF v_paid_cash > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source, category,
                                invoice_number, customer_id, created_by)
    VALUES ('cash', 'deposit', v_paid_cash,
            'INV-' || lpad(v_number::text, 3, '0') || ' — ' || v_customer.name || ' (Cash)',
            'invoice', 'other', v_number, p_customer_id, COALESCE(p_created_by, ''));
  END IF;

  IF v_paid_momo > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source, category,
                                invoice_number, customer_id, created_by)
    VALUES ('mobile_money', 'deposit', v_paid_momo,
            'INV-' || lpad(v_number::text, 3, '0') || ' — ' || v_customer.name || ' (MoMo)',
            'invoice', 'other', v_number, p_customer_id, COALESCE(p_created_by, ''));
  END IF;

  RETURN v_invoice_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION create_invoice(uuid, text, numeric, text, jsonb, text, numeric, text, numeric, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION create_invoice(uuid, text, numeric, text, jsonb, text, numeric, text, numeric, numeric) TO anon, authenticated;

-- ===== 3. Partial / Item-level Sales Return =====
CREATE OR REPLACE FUNCTION return_invoice_items(
  p_caller text,
  p_invoice_id uuid,
  p_items jsonb,
  p_refund_method text DEFAULT 'cash',
  p_note text DEFAULT ''
)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice invoices%ROWTYPE;
  v_item_in jsonb;
  v_inv_item invoice_items%ROWTYPE;
  v_ret_units integer;
  v_avail_units integer;
  v_gross_return numeric := 0;
  v_return_amount numeric := 0;
  v_inv_remaining numeric := 0;
  v_debt_reduction numeric := 0;
  v_cash_refund numeric := 0;
  v_unreturned_left integer := 0;
  v_account text;
  v_reduce_cash numeric := 0;
  v_reduce_momo numeric := 0;
BEGIN
  IF NOT app_is_admin(p_caller) THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;

  v_account := CASE WHEN p_refund_method = 'mobile_money' THEN 'mobile_money' ELSE 'cash' END;

  SELECT * INTO v_invoice FROM invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND';
  END IF;
  IF v_invoice.returned_at IS NOT NULL THEN
    RAISE EXCEPTION 'ALREADY_RETURNED';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ITEMS';
  END IF;

  FOR v_item_in IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_ret_units := COALESCE((v_item_in->>'return_units')::integer, 0);
    IF v_ret_units <= 0 THEN
      CONTINUE;
    END IF;

    SELECT * INTO v_inv_item FROM invoice_items
    WHERE id = (v_item_in->>'invoice_item_id')::uuid
      AND invoice_id = p_invoice_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ITEM_NOT_FOUND';
    END IF;

    v_avail_units := v_inv_item.total_units - COALESCE(v_inv_item.returned_units, 0);
    IF v_ret_units > v_avail_units THEN
      RAISE EXCEPTION 'RETURN_EXCEEDS_SOLD:%:%', v_inv_item.product_name, v_avail_units;
    END IF;

    UPDATE invoice_items
    SET returned_units = COALESCE(returned_units, 0) + v_ret_units
    WHERE id = v_inv_item.id;

    UPDATE products
    SET stock_units = stock_units + v_ret_units
    WHERE id = v_inv_item.product_id;

    INSERT INTO stock_movements (product_id, movement_type, packs, units, quantity_units,
                                 note, customer_id, invoice_id, invoice_number, created_by)
    VALUES (v_inv_item.product_id, 'sale_return', 0, v_ret_units, v_ret_units,
            'RET INV-' || lpad(v_invoice.number::text, 3, '0') || CASE WHEN length(trim(COALESCE(p_note,''))) > 0 THEN ' — ' || trim(p_note) ELSE '' END,
            v_invoice.customer_id, v_invoice.id, v_invoice.number, COALESCE(p_caller, ''));

    v_gross_return := v_gross_return + round(v_ret_units * v_inv_item.unit_price, 2);
  END LOOP;

  IF v_gross_return <= 0 THEN
    RAISE EXCEPTION 'BAD_QUANTITY';
  END IF;

  -- Apply proportional invoice discount
  v_return_amount := round(v_gross_return * (1.0 - COALESCE(v_invoice.discount_percent, 0) / 100.0), 2);
  v_return_amount := LEAST(v_return_amount, v_invoice.total);

  -- Reduce debt first, then refund remaining paid amount from treasury
  v_inv_remaining := GREATEST(v_invoice.total - v_invoice.paid_amount, 0);
  v_debt_reduction := LEAST(v_return_amount, v_inv_remaining);
  v_cash_refund := GREATEST(v_return_amount - v_debt_reduction, 0);

  UPDATE customers
  SET total_purchases = GREATEST(total_purchases - v_return_amount, 0),
      unpaid_debt = GREATEST(unpaid_debt - v_debt_reduction, 0)
  WHERE id = v_invoice.customer_id;

  IF v_cash_refund > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source, category,
                                invoice_number, customer_id, created_by)
    VALUES (v_account, 'withdrawal', v_cash_refund,
            'RETURN INV-' || lpad(v_invoice.number::text, 3, '0') || ' — ' || v_invoice.customer_name ||
            CASE WHEN length(trim(COALESCE(p_note,''))) > 0 THEN ' (' || trim(p_note) || ')' ELSE '' END,
            'refund', 'other', v_invoice.number, v_invoice.customer_id, COALESCE(p_caller, ''));

    IF v_account = 'cash' THEN
      v_reduce_cash := LEAST(v_cash_refund, COALESCE(v_invoice.paid_cash, 0));
      v_reduce_momo := LEAST(GREATEST(v_cash_refund - v_reduce_cash, 0), COALESCE(v_invoice.paid_momo, 0));
    ELSE
      v_reduce_momo := LEAST(v_cash_refund, COALESCE(v_invoice.paid_momo, 0));
      v_reduce_cash := LEAST(GREATEST(v_cash_refund - v_reduce_momo, 0), COALESCE(v_invoice.paid_cash, 0));
    END IF;
  END IF;

  SELECT COALESCE(SUM(GREATEST(total_units - COALESCE(returned_units, 0), 0)), 0)
  INTO v_unreturned_left
  FROM invoice_items
  WHERE invoice_id = p_invoice_id;

  UPDATE invoices
  SET paid_amount = GREATEST(paid_amount - v_cash_refund, 0),
      paid_cash = GREATEST(COALESCE(paid_cash, 0) - v_reduce_cash, 0),
      paid_momo = GREATEST(COALESCE(paid_momo, 0) - v_reduce_momo, 0),
      returned_at = CASE WHEN v_unreturned_left = 0 THEN now() ELSE returned_at END
  WHERE id = p_invoice_id;

  RETURN v_return_amount;
END;
$$;

REVOKE EXECUTE ON FUNCTION return_invoice_items(text, uuid, jsonb, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION return_invoice_items(text, uuid, jsonb, text, text) TO anon, authenticated;

-- ===== 4. Update return_invoice & delete_invoice for mixed cash/momo & returned_units =====
CREATE OR REPLACE FUNCTION return_invoice(p_invoice_id uuid, p_created_by text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice invoices%ROWTYPE;
  v_item invoice_items%ROWTYPE;
  v_left integer;
  v_remaining numeric;
  v_cash_part numeric;
  v_momo_part numeric;
BEGIN
  IF NOT app_is_admin(p_created_by) THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;
  SELECT * INTO v_invoice FROM invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND';
  END IF;
  IF v_invoice.returned_at IS NOT NULL THEN
    RAISE EXCEPTION 'ALREADY_RETURNED';
  END IF;

  v_cash_part := COALESCE(v_invoice.paid_cash, 0);
  v_momo_part := COALESCE(v_invoice.paid_momo, 0);
  IF v_cash_part = 0 AND v_momo_part = 0 AND v_invoice.paid_amount > 0 THEN
    IF v_invoice.payment_method = 'mobile_money' THEN
      v_momo_part := v_invoice.paid_amount;
    ELSE
      v_cash_part := v_invoice.paid_amount;
    END IF;
  END IF;
  v_remaining := GREATEST(v_invoice.total - (v_cash_part + v_momo_part), 0);

  FOR v_item IN SELECT * FROM invoice_items WHERE invoice_id = p_invoice_id
  LOOP
    v_left := GREATEST(v_item.total_units - COALESCE(v_item.returned_units, 0), 0);
    IF v_left > 0 THEN
      UPDATE products SET stock_units = stock_units + v_left WHERE id = v_item.product_id;
      UPDATE invoice_items SET returned_units = v_item.total_units WHERE id = v_item.id;
      INSERT INTO stock_movements (product_id, movement_type, packs, units, quantity_units,
                                   note, customer_id, invoice_id, invoice_number, created_by)
      VALUES (v_item.product_id, 'sale_return', 0, v_left, v_left,
              'INV-' || lpad(v_invoice.number::text, 3, '0'), v_invoice.customer_id,
              v_invoice.id, v_invoice.number, COALESCE(p_created_by, ''));
    END IF;
  END LOOP;

  UPDATE customers
  SET total_purchases = GREATEST(total_purchases - v_invoice.total, 0),
      unpaid_debt = GREATEST(unpaid_debt - v_remaining, 0)
  WHERE id = v_invoice.customer_id;

  IF v_cash_part > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source, category,
                                invoice_number, customer_id, created_by)
    VALUES ('cash', 'withdrawal', v_cash_part,
            'RETURN INV-' || lpad(v_invoice.number::text, 3, '0') || ' — ' || v_invoice.customer_name || ' (Cash)',
            'refund', 'other', v_invoice.number, v_invoice.customer_id, COALESCE(p_created_by, ''));
  END IF;
  IF v_momo_part > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source, category,
                                invoice_number, customer_id, created_by)
    VALUES ('mobile_money', 'withdrawal', v_momo_part,
            'RETURN INV-' || lpad(v_invoice.number::text, 3, '0') || ' — ' || v_invoice.customer_name || ' (MoMo)',
            'refund', 'other', v_invoice.number, v_invoice.customer_id, COALESCE(p_created_by, ''));
  END IF;

  UPDATE invoices SET returned_at = now() WHERE id = p_invoice_id;
END;
$$;

CREATE OR REPLACE FUNCTION delete_invoice(p_invoice_id uuid, p_created_by text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice invoices%ROWTYPE;
  v_remaining numeric;
  v_cash_part numeric;
  v_momo_part numeric;
BEGIN
  IF NOT app_is_admin(p_created_by) THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;

  SELECT * INTO v_invoice FROM invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVOICE_NOT_FOUND';
  END IF;
  IF v_invoice.returned_at IS NOT NULL THEN
    RAISE EXCEPTION 'ALREADY_RETURNED';
  END IF;

  v_cash_part := COALESCE(v_invoice.paid_cash, 0);
  v_momo_part := COALESCE(v_invoice.paid_momo, 0);
  IF v_cash_part = 0 AND v_momo_part = 0 AND v_invoice.paid_amount > 0 THEN
    IF v_invoice.payment_method = 'mobile_money' THEN
      v_momo_part := v_invoice.paid_amount;
    ELSE
      v_cash_part := v_invoice.paid_amount;
    END IF;
  END IF;
  v_remaining := GREATEST(v_invoice.total - (v_cash_part + v_momo_part), 0);

  INSERT INTO stock_movements (product_id, movement_type, packs, units, quantity_units, note,
                               customer_id, invoice_id, invoice_number, created_by)
  SELECT it.product_id, 'sale_return', 0,
         GREATEST(it.total_units - COALESCE(it.returned_units, 0), 0),
         GREATEST(it.total_units - COALESCE(it.returned_units, 0), 0),
         'delete_invoice:' || v_invoice.number, v_invoice.customer_id, v_invoice.id,
         v_invoice.number, p_created_by
  FROM invoice_items it
  WHERE it.invoice_id = v_invoice.id
    AND GREATEST(it.total_units - COALESCE(it.returned_units, 0), 0) > 0;

  UPDATE products p
  SET stock_units = p.stock_units + GREATEST(it.total_units - COALESCE(it.returned_units, 0), 0)
  FROM invoice_items it
  WHERE it.invoice_id = v_invoice.id AND it.product_id = p.id;

  UPDATE customers
  SET unpaid_debt = GREATEST(unpaid_debt - v_remaining, 0),
      total_purchases = GREATEST(total_purchases - v_invoice.total, 0)
  WHERE id = v_invoice.customer_id;

  IF v_cash_part > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source, category,
                                invoice_number, customer_id, created_by)
    VALUES ('cash', 'withdrawal', v_cash_part,
            'invoice_delete:' || v_invoice.number || ' (Cash)', 'refund', 'other',
            v_invoice.number, v_invoice.customer_id, p_created_by);
  END IF;
  IF v_momo_part > 0 THEN
    INSERT INTO ledger_entries (account, entry_type, amount, description, source, category,
                                invoice_number, customer_id, created_by)
    VALUES ('mobile_money', 'withdrawal', v_momo_part,
            'invoice_delete:' || v_invoice.number || ' (MoMo)', 'refund', 'other',
            v_invoice.number, v_invoice.customer_id, p_created_by);
  END IF;

  DELETE FROM invoice_items WHERE invoice_id = v_invoice.id;
  DELETE FROM invoices WHERE id = v_invoice.id;
END;
$$;

REVOKE EXECUTE ON FUNCTION return_invoice(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION return_invoice(uuid, text) TO anon, authenticated;
REVOKE EXECUTE ON FUNCTION delete_invoice(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION delete_invoice(uuid, text) TO anon, authenticated;

-- ===== 5. Ledger manual with category & available balance check =====
DROP FUNCTION IF EXISTS ledger_manual(text, text, text, numeric, text, text);
DROP FUNCTION IF EXISTS ledger_update_manual(text, uuid, text, text, numeric, text);

CREATE OR REPLACE FUNCTION ledger_manual(
  p_caller text,
  p_account text,
  p_entry_type text,
  p_amount numeric,
  p_description text,
  p_created_by text,
  p_category text DEFAULT 'other'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_balance numeric := 0;
  v_cat text;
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

  v_cat := COALESCE(p_category, 'other');
  IF v_cat NOT IN ('operating_expense','personal_withdrawal','capital','other') THEN
    v_cat := 'other';
  END IF;

  IF p_entry_type = 'withdrawal' THEN
    SELECT COALESCE(SUM(CASE WHEN entry_type = 'deposit' THEN amount ELSE -amount END), 0)
    INTO v_balance
    FROM ledger_entries
    WHERE account = p_account;

    IF p_amount > v_balance THEN
      RAISE EXCEPTION 'INSUFFICIENT_BALANCE:%', v_balance;
    END IF;
  END IF;

  INSERT INTO ledger_entries (account, entry_type, amount, description, source, category, created_by)
  VALUES (p_account, p_entry_type, p_amount,
          COALESCE(NULLIF(trim(p_description), ''),
                   CASE WHEN p_entry_type = 'deposit' THEN 'Manual deposit' ELSE 'Manual withdrawal' END),
          'manual', v_cat, COALESCE(p_created_by, ''));
END;
$$;

CREATE OR REPLACE FUNCTION ledger_update_manual(
  p_caller text,
  p_id uuid,
  p_account text,
  p_entry_type text,
  p_amount numeric,
  p_description text,
  p_category text DEFAULT 'other'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_source text;
  v_balance numeric := 0;
  v_cat text;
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

  v_cat := COALESCE(p_category, 'other');
  IF v_cat NOT IN ('operating_expense','personal_withdrawal','capital','other') THEN
    v_cat := 'other';
  END IF;

  SELECT source INTO v_source FROM ledger_entries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTRY_NOT_FOUND';
  END IF;
  IF v_source <> 'manual' THEN
    RAISE EXCEPTION 'MANUAL_ONLY';
  END IF;

  IF p_entry_type = 'withdrawal' THEN
    SELECT COALESCE(SUM(CASE WHEN entry_type = 'deposit' THEN amount ELSE -amount END), 0)
    INTO v_balance
    FROM ledger_entries
    WHERE account = p_account AND id <> p_id;

    IF p_amount > v_balance THEN
      RAISE EXCEPTION 'INSUFFICIENT_BALANCE:%', v_balance;
    END IF;
  END IF;

  UPDATE ledger_entries
  SET account = p_account,
      entry_type = p_entry_type,
      amount = p_amount,
      category = v_cat,
      description = COALESCE(NULLIF(trim(p_description), ''),
                             CASE WHEN p_entry_type = 'deposit' THEN 'Manual deposit' ELSE 'Manual withdrawal' END)
  WHERE id = p_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION ledger_manual(text, text, text, numeric, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_manual(text, text, text, numeric, text, text, text) TO anon, authenticated;
REVOKE EXECUTE ON FUNCTION ledger_update_manual(text, uuid, text, text, numeric, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_update_manual(text, uuid, text, text, numeric, text, text) TO anon, authenticated;

-- ===== 6. close_day with opening balances =====
DROP FUNCTION IF EXISTS close_day(text, date, numeric, numeric, numeric, numeric, text, text);

CREATE OR REPLACE FUNCTION close_day(
  p_caller text,
  p_close_date date,
  p_expected_cash numeric,
  p_expected_momo numeric,
  p_actual_cash numeric,
  p_actual_momo numeric,
  p_notes text,
  p_created_by text,
  p_opening_cash numeric DEFAULT 0,
  p_opening_momo numeric DEFAULT 0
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

  INSERT INTO day_closes (close_date, opening_cash, opening_momo, expected_cash, expected_momo,
                          actual_cash, actual_momo, difference_cash, difference_momo, notes, created_by)
  VALUES (p_close_date, COALESCE(p_opening_cash, 0), COALESCE(p_opening_momo, 0),
          p_expected_cash, p_expected_momo, p_actual_cash, p_actual_momo,
          round(p_actual_cash - p_expected_cash, 2), round(p_actual_momo - p_expected_momo, 2),
          COALESCE(p_notes, ''), COALESCE(p_created_by, ''))
  ON CONFLICT (close_date) DO UPDATE
  SET opening_cash = EXCLUDED.opening_cash,
      opening_momo = EXCLUDED.opening_momo,
      expected_cash = EXCLUDED.expected_cash,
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

REVOKE EXECUTE ON FUNCTION close_day(text, date, numeric, numeric, numeric, numeric, text, text, numeric, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION close_day(text, date, numeric, numeric, numeric, numeric, text, text, numeric, numeric) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';



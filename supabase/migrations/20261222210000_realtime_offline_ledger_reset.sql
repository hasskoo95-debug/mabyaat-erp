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

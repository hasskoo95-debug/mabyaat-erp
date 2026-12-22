-- =====================================================================
-- Mabyaat ERP — Combined Migration (Run once in Supabase SQL Editor)
-- Includes: audit fixes, advisory locks, logout, and 2-session support
-- =====================================================================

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

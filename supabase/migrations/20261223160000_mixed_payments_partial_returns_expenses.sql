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

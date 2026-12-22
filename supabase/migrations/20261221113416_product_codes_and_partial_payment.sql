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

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

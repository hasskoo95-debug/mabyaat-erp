/*
# Inventory Stock Adjustment (Damaged / Loss & Surplus)

1. Schema changes (idempotent)
- Widen `stock_movements.movement_type` check constraint to allow
  `'adjustment_loss'` (damaged / missing / shortage) and `'adjustment_surplus'` (inventory surplus).
- Add `unit_cost` and `total_cost` snapshot columns to `stock_movements` so
  damaged/loss cost is accurately deducted from Net Profit in Reports.

2. New atomic RPC
- `adjust_stock(p_caller, p_product_id, p_type, p_packs, p_units, p_note)`
  Admin-only. Locks product row, validates non-negative resulting stock on loss,
  updates `products.stock_units`, and logs `stock_movements` with cost snapshot.
*/

ALTER TABLE stock_movements
  DROP CONSTRAINT IF EXISTS stock_movements_movement_type_check;

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_movement_type_check
  CHECK (movement_type IN ('stock_in','sale','sale_return','adjustment_loss','adjustment_surplus'));

ALTER TABLE stock_movements
  ADD COLUMN IF NOT EXISTS unit_cost numeric(14,2) NOT NULL DEFAULT 0;

ALTER TABLE stock_movements
  ADD COLUMN IF NOT EXISTS total_cost numeric(14,2) NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION adjust_stock(
  p_caller text,
  p_product_id uuid,
  p_type text,
  p_packs integer,
  p_units integer,
  p_note text
)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_product products%ROWTYPE;
  v_total_units integer;
  v_total_cost numeric;
BEGIN
  IF NOT app_is_admin(p_caller) THEN
    RAISE EXCEPTION 'ADMIN_ONLY';
  END IF;
  IF p_type NOT IN ('adjustment_loss','adjustment_surplus') THEN
    RAISE EXCEPTION 'BAD_ADJUSTMENT_TYPE';
  END IF;
  IF p_packs IS NULL OR p_units IS NULL OR p_packs < 0 OR p_units < 0 OR (p_packs + p_units) <= 0 THEN
    RAISE EXCEPTION 'BAD_QUANTITY';
  END IF;

  SELECT * INTO v_product FROM products WHERE id = p_product_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRODUCT_NOT_FOUND';
  END IF;

  v_total_units := p_packs * v_product.units_per_pack + p_units;
  v_total_cost := round(v_total_units * COALESCE(v_product.cost_price, 0), 2);

  IF p_type = 'adjustment_loss' THEN
    IF v_product.stock_units < v_total_units THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK:%:%', v_product.name, v_product.stock_units;
    END IF;
    UPDATE products SET stock_units = stock_units - v_total_units WHERE id = p_product_id;
  ELSE
    UPDATE products SET stock_units = stock_units + v_total_units WHERE id = p_product_id;
  END IF;

  INSERT INTO stock_movements (
    product_id, movement_type, packs, units, quantity_units,
    unit_cost, total_cost, note, created_by
  )
  VALUES (
    p_product_id, p_type, p_packs, p_units, v_total_units,
    COALESCE(v_product.cost_price, 0), v_total_cost,
    COALESCE(NULLIF(trim(p_note), ''), CASE WHEN p_type = 'adjustment_loss' THEN 'Stock loss/damage' ELSE 'Stock surplus' END),
    COALESCE(p_caller, '')
  );

  RETURN v_total_cost;
END;
$$;

REVOKE EXECUTE ON FUNCTION adjust_stock(text, uuid, text, integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION adjust_stock(text, uuid, text, integer, integer, text) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';

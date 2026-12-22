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

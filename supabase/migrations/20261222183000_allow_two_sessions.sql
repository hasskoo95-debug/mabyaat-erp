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

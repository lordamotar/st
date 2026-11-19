-- =====================================================================
-- 10_owner_bootstrap.sql — первый вход руководителя из .env.
-- Сервер при запуске вызывает ensure_owner_login(OWNER_LOGIN, OWNER_PASSWORD).
-- Функция что-то делает, только пока ни у одного активного руководителя нет логина;
-- дальше логины и пароли меняются на странице «Сотрудники», .env их не перезаписывает.
-- =====================================================================
\set ON_ERROR_STOP on

CREATE FUNCTION ensure_owner_login(p_login text, p_password text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE oid int;
BEGIN
  IF EXISTS (SELECT 1 FROM user_logins l JOIN users u ON u.id = l.user_id WHERE u.role = 'owner' AND u.active) THEN
    RETURN false;
  END IF;
  IF length(coalesce(p_password, '')) < 8 THEN
    RAISE EXCEPTION 'OWNER_PASSWORD в .env должен быть не короче 8 символов';
  END IF;
  SELECT id INTO oid FROM users WHERE role = 'owner' AND active ORDER BY id LIMIT 1;
  IF oid IS NULL THEN
    INSERT INTO users (full_name, role) VALUES ('Руководитель', 'owner') RETURNING id INTO oid;
  END IF;
  INSERT INTO user_logins (user_id, login, password_hash)
  VALUES (oid, lower(trim(p_login)), crypt(p_password, gen_salt('bf')))
  ON CONFLICT (user_id) DO UPDATE SET login = EXCLUDED.login, password_hash = EXCLUDED.password_hash, updated_at = now();
  RETURN true;
END $$;

REVOKE EXECUTE ON FUNCTION ensure_owner_login(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_owner_login(text, text) TO st_app;

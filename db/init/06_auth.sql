-- =====================================================================
-- 06_auth.sql — логины и пароли сотрудников для входа в систему.
-- Пароли хранятся только как bcrypt-хеш. У st_app нет доступа к хешам:
-- проверка пароля идёт через функцию check_login.
--
-- Первый вход руководителя (выполнить один раз в Adminer под st_admin):
--   SELECT set_login(1, 'admin', 'длинный_пароль');
-- =====================================================================
\set ON_ERROR_STOP on

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE user_logins (
  user_id        int PRIMARY KEY REFERENCES users(id),
  login          text NOT NULL UNIQUE CHECK (login <> '' AND login = lower(trim(login))),
  password_hash  text NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE user_logins ENABLE ROW LEVEL SECURITY;
-- Руководитель видит логины (но не хеши) — для страницы «Сотрудники»
GRANT SELECT (user_id, login) ON user_logins TO st_app;
CREATE POLICY owner_read ON user_logins FOR SELECT TO st_app USING (is_owner());

-- Проверка входа: id активного сотрудника или NULL. Работает без app.user_id.
CREATE FUNCTION check_login(p_login text, p_password text) RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id FROM user_logins l JOIN users u ON u.id = l.user_id
  WHERE l.login = lower(trim(p_login)) AND u.active
    AND l.password_hash = crypt(p_password, l.password_hash)
$$;

-- Задать или поменять логин и пароль сотрудника (руководитель)
CREATE FUNCTION set_login(p_user_id int, p_login text, p_password text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_owner();
  IF length(coalesce(p_password, '')) < 8 THEN
    RAISE EXCEPTION 'Пароль должен быть не короче 8 символов';
  END IF;
  INSERT INTO user_logins (user_id, login, password_hash)
  VALUES (p_user_id, lower(trim(p_login)), crypt(p_password, gen_salt('bf')))
  ON CONFLICT (user_id) DO UPDATE
    SET login = EXCLUDED.login, password_hash = EXCLUDED.password_hash, updated_at = now();
END $$;

REVOKE EXECUTE ON FUNCTION check_login(text, text), set_login(int, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION check_login(text, text), set_login(int, text, text) TO st_app;

-- =====================================================================
-- 25_twofa.sql — двухфакторный вход через Telegram (мягкий режим).
--  * Сотрудник сам привязывает свой Telegram: программа даёт код-связку, он шлёт его боту безопасности.
--  * После входа по паролю тем, у кого привязан Telegram, приходит 6-значный код; без него вход не завершить.
--  * Кто не привязал — входит как раньше и видит напоминание. Никто не блокируется.
--  * Руководитель может сбросить 2FA сотруднику (как сбрасывает пароль), если тот потерял Telegram.
--  * Все поля ниже доступны только через SECURITY DEFINER-функции: у st_app нет прав на их чтение.
-- =====================================================================
\set ON_ERROR_STOP on

ALTER TABLE user_logins
  ADD COLUMN twofa_chat_id   text CHECK (twofa_chat_id ~ '^-?[0-9]{1,20}$'),  -- личный чат сотрудника с ботом
  ADD COLUMN twofa_code_hash text,         -- хеш текущего кода входа (как пароль, bcrypt)
  ADD COLUMN twofa_code_until timestamptz, -- срок действия кода
  ADD COLUMN twofa_tries     int NOT NULL DEFAULT 0,  -- попытки ввода текущего кода
  ADD COLUMN twofa_link_code text,         -- код-связка для привязки Telegram
  ADD COLUMN twofa_link_until timestamptz; -- срок действия кода-связки

-- Привязан ли Telegram у сотрудника (для /api/me и списка сотрудников)
CREATE FUNCTION has_twofa(p_id int) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT twofa_chat_id IS NOT NULL FROM user_logins WHERE user_id = p_id
$$;

-- Вход по паролю пройден: если Telegram привязан — выдать код и вернуть {chat, code}; иначе NULL
CREATE FUNCTION twofa_issue(p_id int) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_chat text; v_code text;
BEGIN
  SELECT l.twofa_chat_id INTO v_chat FROM user_logins l JOIN users u ON u.id = l.user_id
    WHERE l.user_id = p_id AND u.active;
  IF v_chat IS NULL THEN RETURN NULL; END IF;
  v_code := lpad(floor(random() * 1000000)::int::text, 6, '0');
  UPDATE user_logins SET twofa_code_hash = crypt(v_code, gen_salt('bf')),
         twofa_code_until = now() + interval '5 minutes', twofa_tries = 0 WHERE user_id = p_id;
  RETURN jsonb_build_object('chat', v_chat, 'code', v_code);
END $$;

-- Проверка кода входа: не истёк, попыток меньше 5, сотрудник активен. Верный код — гасим, неверный — +1 попытка
CREATE FUNCTION twofa_check(p_id int, p_code text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE l user_logins; ok boolean;
BEGIN
  SELECT * INTO l FROM user_logins WHERE user_id = p_id;
  IF NOT FOUND OR l.twofa_code_hash IS NULL OR l.twofa_code_until < now() OR l.twofa_tries >= 5 THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_id AND active) THEN RETURN false; END IF;
  ok := l.twofa_code_hash = crypt(coalesce(p_code, ''), l.twofa_code_hash);
  IF ok THEN
    UPDATE user_logins SET twofa_code_hash = NULL, twofa_code_until = NULL, twofa_tries = 0 WHERE user_id = p_id;
  ELSE
    UPDATE user_logins SET twofa_tries = twofa_tries + 1 WHERE user_id = p_id;
  END IF;
  RETURN ok;
END $$;

-- Начать привязку своего Telegram: выдать код-связку (15 минут)
CREATE FUNCTION twofa_begin_link() RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE me int := current_app_user_id(); v text;
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'Войдите в систему'; END IF;
  v := 'ST-' || upper(substr(md5(random()::text), 1, 6));
  UPDATE user_logins SET twofa_link_code = v, twofa_link_until = now() + interval '15 minutes' WHERE user_id = me;
  IF NOT FOUND THEN RAISE EXCEPTION 'Сначала задайте логин и пароль'; END IF;
  RETURN v;
END $$;

-- Действующий код-связка текущего сотрудника (сервер по нему ищет сообщение боту)
CREATE FUNCTION twofa_pending_link() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT twofa_link_code FROM user_logins
    WHERE user_id = current_app_user_id() AND twofa_link_until > now()
$$;

-- Привязать найденный чат к текущему сотруднику
CREATE FUNCTION twofa_confirm_link(p_chat text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE me int := current_app_user_id();
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'Войдите в систему'; END IF;
  IF p_chat !~ '^-?[0-9]{1,20}$' THEN RAISE EXCEPTION 'Неверный идентификатор чата'; END IF;
  UPDATE user_logins SET twofa_chat_id = p_chat, twofa_link_code = NULL, twofa_link_until = NULL WHERE user_id = me;
END $$;

-- Сотрудник сам отключает 2FA
CREATE FUNCTION twofa_disable_self() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE me int := current_app_user_id();
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'Войдите в систему'; END IF;
  UPDATE user_logins SET twofa_chat_id = NULL, twofa_code_hash = NULL, twofa_code_until = NULL,
         twofa_link_code = NULL, twofa_link_until = NULL WHERE user_id = me;
END $$;

-- Руководитель сбрасывает 2FA сотруднику (потерян Telegram)
CREATE FUNCTION twofa_reset(p_user_id int) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_owner();
  UPDATE user_logins SET twofa_chat_id = NULL, twofa_code_hash = NULL, twofa_code_until = NULL,
         twofa_link_code = NULL, twofa_link_until = NULL WHERE user_id = p_user_id;
END $$;

REVOKE EXECUTE ON FUNCTION has_twofa(int), twofa_issue(int), twofa_check(int, text), twofa_begin_link(),
  twofa_pending_link(), twofa_confirm_link(text), twofa_disable_self(), twofa_reset(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION has_twofa(int), twofa_issue(int), twofa_check(int, text), twofa_begin_link(),
  twofa_pending_link(), twofa_confirm_link(text), twofa_disable_self(), twofa_reset(int) TO st_app;
